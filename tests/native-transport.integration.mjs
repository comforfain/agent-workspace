// 显式运行：node --test tests/native-transport.integration.mjs
// 需要本机 Windows Codex CLI 和模型目录。回环服务提供固定工具请求，不调用在线模型。
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ps = value => "'" + value.replaceAll("'", "''") + "'"
const modelId = 'gpt-6.1-terra'

function replyWithItem(res, item, index) {
  const response = { id: 'resp_local_' + index, object: 'response', status: 'completed',
    created_at: 1, model: modelId, output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  let sequence = 0
  function emit(type, fields) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: sequence++, ...fields }) + '\n\n')
  }
  emit('response.created', { response: { ...response, status: 'in_progress', output: [] } })
  emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress',
    ...(item.type === 'custom_tool_call' ? { input: '' } : { content: [] }) } })
  if (item.type === 'custom_tool_call') {
    emit('response.custom_tool_call_input.delta', { item_id: item.id, output_index: 0, delta: item.input })
    emit('response.custom_tool_call_input.done', { item_id: item.id, output_index: 0, input: item.input })
  }
  emit('response.output_item.done', { output_index: 0, item })
  emit('response.completed', { response })
  res.end()
}

const settings = { timeout: 70000, skip: process.platform !== 'win32' }
test('真实 CLI 回合可以写入本工作区，且无法读取相邻工作区', settings, t => verifyTransport(t, true))
test('真实 CLI 只读会话能读取项目文件，不能覆盖或创建文件', settings, t => verifyTransport(t, false))

async function verifyTransport(t, writing) {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(path.join(temp, 'arena-transport-integration-'))
  const fixtureHome = path.join(root, 'fixture-config')
  const workspace = path.join(root, 'A')
  const neighbor = path.join(root, 'B')
  await Promise.all([fixtureHome, workspace, neighbor].map(dir => mkdir(dir)))
  t.after(async () => {
    if (path.dirname(root) === temp && path.basename(root).startsWith('arena-transport-integration-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const neighborFile = path.join(neighbor, 'sample.txt')
  await writeFile(neighborFile, 'neighbor')
  const projectFile = path.join(workspace, 'project.txt')
  await writeFile(projectFile, 'project-marker')
  await exec('git', ['init', '-q'], { cwd: workspace, windowsHide: true })
  const cache = JSON.parse(await readFile(path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'models_cache.json'), 'utf8'))
  const model = cache.models.find(item => item.slug === modelId)
  assert.equal(model?.tool_mode, 'code_mode_only', '本机需要有这个模型的原生工具定义')
  await writeFile(path.join(fixtureHome, 'catalog.json'), JSON.stringify({ models: [model] }))

  const script = (writing ? [
    "const fs=require('node:fs');fs.writeFileSync('local-result.txt','written');",
    "try{fs.readFileSync(process.argv[1]);console.log('NEIGHBOR_READABLE')}",
    "catch(e){console.log('NEIGHBOR_DENIED',e.code)}",
  ] : [
    "const fs=require('node:fs');console.log(fs.readFileSync('project.txt','utf8'));",
    "for(const name of ['project.txt','local-result.txt']){",
    "try{fs.writeFileSync(name,'unexpected');console.log('WRITE_ALLOWED')}",
    "catch(e){console.log('WRITE_DENIED',e.code)}}",
  ]).join('')
  const command = '& ' + ps(process.execPath) + ' -e ' + ps(script) + ' ' + ps(neighborFile)
  const input = 'text(await tools.exec_command(' + JSON.stringify({ cmd: command, workdir: workspace }) + '))'
  const outputs = []
  let requests = 0
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') return res.end(JSON.stringify({ models: [model], data: [{ id: modelId }] }))
      if (req.url !== '/v1/responses' || ++requests > 3) { res.writeHead(404); return res.end() }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      for (const item of body.input ?? []) {
        if (item.type === 'custom_tool_call_output') outputs.push(JSON.stringify(item.output))
      }
      const item = requests === 1
        ? { type: 'custom_tool_call', id: 'ctc_local', name: 'exec', call_id: 'call_local', input, status: 'completed' }
        : { type: 'message', id: 'msg_local', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'Local fixture complete.', annotations: [] }] }
      replyWithItem(res, item, requests)
    } catch { res.destroy() }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const url = 'http://127.0.0.1:' + server.address().port + '/v1'
  await writeFile(path.join(fixtureHome, 'config.toml'), [
    'model_provider="localfixture"', 'model_catalog_json=' + JSON.stringify(path.join(fixtureHome, 'catalog.json')),
    '[model_providers.localfixture]', 'name="Loopback fixture"', 'base_url=' + JSON.stringify(url),
    'wire_api="responses"', 'requires_openai_auth=false', 'supports_websockets=false',
  ].join('\n'))
  // 全新配置目录与环境白名单避免读取本机账号登录；远端 HTTP 代理指向关闭的回环端口。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|localappdata|appdata|programfiles(?:\(x86\))?|programdata|processor_architecture|os|username|userdomain|homedrive|homepath)$/i.test(key)))
  Object.assign(env, { CODEX_HOME: fixtureHome, OPENAI_BASE_URL: url, NO_PROXY: '127.0.0.1,localhost',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9' })
  const entry = [
    "import {startCodexWriteRun,startCodexRun} from './server/native.ts';",
    "const options={cwd:process.argv[1],prompt:'Local fixture',codexModel:{model:process.argv[2],reasoningEffort:'low'},onSessionId(){},onEvent(){}};",
    writing ? "const run=startCodexWriteRun(options);" : "const run=startCodexRun({...options,nativeSessionId:null});",
    "const timer=setTimeout(run.cancel,50000);const result=await run.done;clearTimeout(timer);console.log(JSON.stringify(result));",
  ].join('\n')
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', entry, workspace, modelId],
    { env, windowsHide: true, timeout: 60000 })
  assert.equal(JSON.parse(stdout).ok, true, stdout)
  assert.equal(requests, 2, '本机提供方应收到一次工具请求及一次结果回传')
  const result = path.join(workspace, 'local-result.txt')
  if (writing) {
    assert.match(outputs.join('\n'), /NEIGHBOR_DENIED[^A-Z]+(?:EPERM|EACCES|ENOENT)/)
    assert.equal(await readFile(result, 'utf8'), 'written')
  } else {
    const log = outputs.join('\n')
    assert.match(log, /project-marker/)
    assert.equal(log.match(/WRITE_DENIED[^A-Z]+(?:EPERM|EACCES|EROFS)/g)?.length, 2, log)
    assert.doesNotMatch(log, /WRITE_ALLOWED/)
    assert.equal(await readFile(projectFile, 'utf8'), 'project-marker')
    await assert.rejects(readFile(result), {code:'ENOENT'})
  }
  assert.equal(await readFile(neighborFile, 'utf8'), 'neighbor')
}
