import assert from 'node:assert/strict'
import { mkdtemp, readFile, unlink, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { detectRuntimes, startCodexRun, startCodexWriteRun, type CodexModel, type NativeEvent } from '../server/native.ts'
import { isVisualPng, visualPngRows } from '../server/visual-png.ts'
import { isModelDenied } from '../shared/model-access.ts'

const thread = '01234567-1234-1234-1234-123456789abc'

function screenshot(width: number, height: number, color = 0) {
  const chunk = (name: string, data: Buffer) => {
    const encoded = Buffer.alloc(data.length + 12)
    encoded.writeUInt32BE(data.length)
    encoded.write(name, 4)
    data.copy(encoded, 8)
    encoded.writeUInt32BE(crc32(encoded.subarray(4, -4)), encoded.length - 4)
    return encoded
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 2], 8)
  const rowSize = width * 3 + 1
  const rows = Buffer.alloc(height * rowSize, color)
  for (let pos = 0; pos < rows.length; pos += rowSize) rows[pos] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

test('原始截图可核对并排画布尺寸，拒绝伪造、截断、篡改及夹带数据', () => {
  const image = screenshot(2200, 721)
  assert.ok(isVisualPng(image, 2200, 721))
  assert.equal(visualPngRows(image, 2200, 721)?.length, (2200 * 3 + 1) * 721)
  assert.ok(!isVisualPng(image, 1100, 720))
  assert.ok(!isVisualPng(image.subarray(0, 33), 2200, 721))
  assert.ok(!isVisualPng(Buffer.concat([image, Buffer.from('extra')]), 2200, 721))
  image[46] ^= 1
  assert.ok(!isVisualPng(image, 2200, 721))
})

// 只替换被调用的 CLI 进程。参数、stdin、JSONL 管道和子进程取消均走原生适配器。
const fixture = String.raw`
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
const args = process.argv.slice(2)
const emit = value => console.log(JSON.stringify(value))
const id = '01234567-1234-1234-1234-123456789abc'
if (args.includes('--version')) { console.log('test-cli 1.2.3'); process.exit(0) }
if (args.includes('mcp')) { emit([{name:'registered_mcp', enabled:true}]); process.exit(0) }
if (args.includes('sandbox')) {
  if (!args.includes('sandbox_mode="read-only"') || !args.includes('prefer_mxc') ||
      !args.includes('windows.sandbox="elevated"') || !args.includes('mcp_servers.registered_mcp.enabled=false') ||
      args.includes('shell_tool') || args.some(arg => arg.startsWith('default_permissions='))) process.exit(17)
  if (existsSync('not-ready')) { console.error('CryptUnprotectData failed: 2148073483'); process.exit(1) }
  console.log('workspace-sandbox-ready')
  process.exit(0)
}
if (!args.includes('mcp_servers.registered_mcp.enabled=false') || !args.includes('read-only') ||
    !args.includes('never') || args.at(-1) !== '-' || args[args.indexOf('--cd') + 1] !== process.cwd()) process.exit(10)
let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
if (prompt === 'resume' && (args[args.indexOf('resume') + 1] !== id || args.indexOf('read-only') > args.indexOf('resume'))) process.exit(11)
if (prompt === 'malformed') { console.log('bad JSON'); process.exit(0) }
emit({type:'thread.started',thread_id: prompt === 'wrong thread' ? id.replace('0123', 'abcd') : id})
const notice = {type:'item.completed',item:{id:'item_0',type:'error',message:'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable the host.'}}
if (args.includes('--image') && prompt !== 'late notice') emit(notice)
if (prompt === 'unknown notice') emit({type:'item.completed',item:{type:'error',message:'Unexpected failure'}})
emit({type:'turn.started'})
if (prompt === 'late notice') emit(notice)
if (prompt === 'visual tool') {
  emit({type:'item.started',item:{type:'web_search'}})
  emit({type:'item.completed',item:{type:'agent_message',text:'ignored'}})
  emit({type:'turn.completed'})
  process.exit(0)
}
if (prompt === 'report argv' || prompt === 'late notice' || prompt === 'unknown notice') {
  emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(args)}})
  emit({type:'turn.completed'})
  process.exit(0)
}
if (prompt === 'incomplete') process.exit(0)
if (prompt === 'failed') { emit({type:'turn.failed',error:{message:'quota exceeded'}}); process.exit(1) }
if (prompt.startsWith('denied ')) {
  const response = {type:'error',status:400,request_id:'do-not-copy',error:{type:'invalid_request_error',
    code:'model_not_found',subreason:'model_not_in_accessible_catalog',
    message:"The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."}}
  if (prompt === 'denied assistant') emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(response)}})
  else if (prompt === 'denied turn') emit({type:'turn.failed',error:{message:JSON.stringify(response)}})
  else if (prompt === 'denied quota') emit({type:'error',status:429,message:JSON.stringify(response)})
  else emit(response)
  if (prompt === 'denied cancelled') await new Promise(resolve => setTimeout(resolve, 5000))
  if (prompt !== 'denied retry') process.exit(1)
}
if (prompt === 'retry') emit({type:'error',message:'暂时断开，正在重连'})
if (prompt === 'cancel') {
  const worker = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 7000)'], {stdio:'ignore'})
  emit({type:'item.completed',item:{type:'agent_message',text:String(worker.pid)}})
  await new Promise(resolve => setTimeout(resolve, 7000))
}
emit({type:'item.started',item:{type:'command_execution',command:'read file'}})
emit({type:'item.completed',item:{type:'command_execution',command:'read file',exit_code:0}})
const item = Buffer.from(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'中文 ' + prompt}}))
const split = item.indexOf(Buffer.from('中')) + 1
process.stdout.write(item.subarray(0, split))
await new Promise(resolve => setTimeout(resolve, 10))
process.stdout.write(item.subarray(split))
console.log()
process.stdout.write(JSON.stringify({type:'turn.completed'}))
if (prompt === 'late error' || prompt === 'broken tail') {
  console.log()
  await new Promise(resolve => setTimeout(resolve, 30))
  if (prompt === 'late error') emit({type:'error',message:'late failure'})
  else process.stdout.write('{"type":')
}
if (prompt === 'hold stderr' || prompt === 'hold stdout') {
  console.log()
  // 主进程正常退出，后代只继承一条管道，在测试目录外自行结束。
  const stdio = prompt === 'hold stderr' ? ['ignore','ignore','inherit'] : ['ignore','inherit','ignore']
  // Windows 默认在父进程结束时关闭其 Job 中的工具，独立进程才会继续占用继承的句柄。
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4500)'], {
    stdio, cwd: tmpdir(), windowsHide: true, detached: true,
  }).unref()
}
if (prompt === 'nonzero') process.exitCode = 5
`

test('原生 CLI 检测、只读运行与会话恢复', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-native-'))
  const exe = join(dir, 'fixture.mjs')
  await writeFile(exe, fixture)
  const previous = [process.env.AGENT_WORKSPACE_CODEX_PATH, process.env.AGENT_WORKSPACE_AGY_PATH]
  process.env.AGENT_WORKSPACE_CODEX_PATH = exe
  process.env.AGENT_WORKSPACE_AGY_PATH = exe
  t.after(async () => {
    for (const [index, key] of ['AGENT_WORKSPACE_CODEX_PATH', 'AGENT_WORKSPACE_AGY_PATH'].entries()) {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    }
    await unlink(exe)
    await rmdir(dir)
  })
  function run(prompt: string, nativeSessionId: string | null = null,
    options: { codexModel?: CodexModel; onEvent?: (event: NativeEvent) => void; images?: readonly Buffer[] } = {}) {
    const events: NativeEvent[] = []
    const ids: string[] = []
    const handle = startCodexRun({
      cwd: dir, prompt, nativeSessionId, codexModel: options.codexModel, images: options.images, onSessionId: id => ids.push(id),
      onEvent(event) { events.push(event); options.onEvent?.(event) },
    })
    return { ...handle, events, ids }
  }
  await t.test('探测实际版本，首轮从 stdin 读取包含特殊字符的完整提示', async () => {
    const runtimes = await detectRuntimes()
    assert.equal(runtimes.codex.version, '1.2.3')
    assert.equal(runtimes.antigravity.version, '1.2.3')
    const prompt = '--version "你好" & echo\n下一行'
    const run1 = run(prompt)
    assert.deepEqual(await run1.done, { ok: true, cancelled: false })
    assert.deepEqual(run1.ids, [thread])
    assert.equal(run1.events.filter(e => e.kind === 'tool').length, 2)
    assert.deepEqual(run1.events.at(-1), { kind: 'assistant', text: '中文 ' + prompt })
  })
  await t.test('Windows 只读预检失败时不启动模型，也不绕过沙盒续接', {skip: process.platform !== 'win32'}, async () => {
    const unavailable = join(dir, 'not-ready')
    await writeFile(unavailable, '')
    try {
      for (const id of [null, thread]) {
        const attempt = run('report argv', id)
        const result = await attempt.done
        assert.equal(result.ok, false)
        assert.match(result.error!, /只读沙盒未就绪.*未调用模型.*2148073483/)
        assert.deepEqual(attempt.ids, [])
        assert.deepEqual(attempt.events, [])
      }
    } finally { await unlink(unavailable) }
  })
  await t.test('明确续接指定 ID，保留原生自动重连后的真实成功', async () => {
    assert.equal((await run('resume', thread).done).ok, true)
    assert.equal((await run('retry', thread).done).ok, true)
    assert.match((await run('wrong thread', thread).done).error!, /不匹配/)
    assert.match((await run('resume', '--last').done).error!, /无效/)
  })
  await t.test('工作台模型配置传入实际执行的子命令，未配置的项继承 CLI 默认值', async () => {
    async function argsFor(id: string | null, codexModel?: CodexModel): Promise<string[]> {
      const execution = run('report argv', id, { codexModel })
      assert.equal((await execution.done).ok, true)
      return JSON.parse(execution.events.find(e => e.kind === 'assistant')!.text)
    }
    const configured = { model: 'gpt-6.1-terra', reasoningEffort: 'low' }
    const flags = ['--model', configured.model]
    for (const id of [null, thread]) {
      const args = await argsFor(id, configured)
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
      assert.ok(!args.some(arg => arg.startsWith('default_permissions=')))
      if (process.platform === 'win32') {
        const options = args.slice(0, args.indexOf('exec'))
        assert.equal(options[options.indexOf('prefer_mxc') - 1], '--enable')
        assert.ok(options.includes('windows.sandbox="elevated"'))
      }
      const subcommand = id ? 'resume' : 'exec'
      const start = args.indexOf(subcommand) + 1
      assert.ok(args.slice(0, args.indexOf('exec')).includes('model_reasoning_effort="low"'))
      assert.ok(!args.slice(args.indexOf('exec')).includes('-c'))
      assert.ok(!args.includes('--image') && !args.includes('--ephemeral'))
      assert.deepEqual(args.slice(start, start + flags.length), flags)
      if (id) assert.deepEqual(args.slice(start + flags.length), [id, '-'])
      const inherited = await argsFor(id)
      assert.ok(!inherited.includes('--model'))
      assert.ok(!inherited.some(arg => arg.startsWith('model_reasoning_effort=')))
    }
    const modelOnly = await argsFor(null, { model: configured.model })
    assert.equal(modelOnly[modelOnly.indexOf('--model') + 1], configured.model)
    assert.ok(!modelOnly.some(arg => arg.startsWith('model_reasoning_effort=')))
  })
  await t.test('新只读会话按顺序附两张或三张受管图片，关闭工具与搜索，拒绝路径、续接、混合尺寸和覆盖', async () => {
    const image = screenshot(390, 610)
    const desktop = screenshot(1100, 720)
    const images = [image, screenshot(390, 610, 255)]
    const trio = [...images, screenshot(390, 610, 42)]
    for (const invalid of [[], [image], [image, desktop], [...images, desktop], [...trio, image],
      [image, Buffer.alloc(4 * 1024 * 1024 + 1)], [...images, Buffer.from('invalid')],
      [image, Buffer.from('invalid')], [...images, '03.png'] as unknown as Buffer[], ['01.png', '02.png'] as unknown as Buffer[]]) {
      const request = run('report argv', null, {images: invalid})
      assert.equal((await request.done).ok, false)
      assert.deepEqual(request.ids, [])
    }
    assert.match((await run('report argv', thread, {images}).done).error!, /只读评审/)
    const write = {cwd: dir, prompt: 'report argv', images, onSessionId() {}, onEvent() {}}
    assert.match((await startCodexWriteRun(write).done).error!, /只读评审/)
    for (const batch of [images, [desktop, desktop], trio, [desktop, desktop, desktop]]) {
      const request = run('report argv', null, {images: batch})
      assert.deepEqual(await request.done, {ok: true, cancelled: false})
      const args: string[] = JSON.parse(request.events.find(e => e.kind === 'assistant')!.text)
      const at = args.indexOf('--ephemeral')
      assert.ok(at > args.indexOf('exec'))
      const names = ['01.png', '02.png', '03.png'].slice(0, batch.length)
      assert.equal(args.filter(arg => arg === '--image').length, names.length)
      assert.deepEqual(args.slice(at, at + 1 + names.length * 2), ['--ephemeral', ...names.flatMap(name => ['--image', name])])
      assert.ok(args.includes('web_search="disabled"'))
      for (const flag of ['shell_tool', 'unified_exec', 'image_generation', 'view_image', 'code_mode_host']) {
        assert.equal(args[args.indexOf(flag) - 1], '--disable')
      }
      const repeated = run('report argv', null, {images: [image, image]})
      assert.match((await repeated.done).error!, /临时评审目录/)
      assert.deepEqual(repeated.ids, [])
      for (const [index, name] of names.entries()) {
        const file = join(dir, name)
        assert.deepEqual(await readFile(file), batch[index])
        await unlink(file)
      }
    }
    for (const prompt of ['visual tool', 'late notice', 'unknown notice']) {
      const blocked = run(prompt, null, {images})
      assert.match((await blocked.done).error!, /非文本操作/)
      assert.ok(!blocked.events.some(event => event.kind === 'assistant'))
      for (const name of ['01.png', '02.png']) await unlink(join(dir, name))
    }
  })
  await t.test('拒绝缺少完成事件、解析错误以及非零退出，保留原生报错', async () => {
    assert.match((await run('incomplete').done).error!, /完整/)
    assert.match((await run('malformed').done).error!, /JSONL/)
    assert.match((await run('nonzero').done).error!, /5/)
    assert.equal((await run('failed').done).error, 'quota exceeded')
  })
  await t.test('只把当前请求的最终模型拒绝交给上层，重连成功、助手文本、额度错误和取消都不算', async () => {
    const model = 'gpt-6.2-sol'
    const codexModel = {model}
    for (const prompt of ['denied raw', 'denied turn', 'denied assistant', 'denied quota', 'denied retry']) {
      const execution = run(prompt, null, {codexModel})
      const result = await execution.done
      assert.equal(result.ok, prompt === 'denied retry')
      assert.equal(isModelDenied(result.error, model), prompt === 'denied raw' || prompt === 'denied turn')
      assert.doesNotMatch(result.error ?? '', /do-not-copy/)
      if (prompt === 'denied raw') assert.ok(execution.events.some(e => e.kind === 'error' && e.text.includes('换一个模型')))
    }
    const other = await run('denied raw', null, {codexModel:{model:'other'}}).done
    assert.equal(isModelDenied(other.error, 'other'), false)
    const cancelled = run('denied cancelled', null, {codexModel, onEvent(e) {
      if (e.kind === 'error') cancelled.cancel()
    }})
    assert.deepEqual(await cancelled.done, {ok:false, cancelled:true})
  })
  await t.test('完成事件之后仍检查晚到的错误和末尾不完整的 JSONL', async () => {
    for (const prompt of ['late error', 'broken tail']) {
      const result = await run(prompt).done
      assert.equal(result.ok, false, prompt)
      assert.equal(result.cancelled, false)
      assert.match(result.error!, prompt === 'late error' ? /late failure/ : /JSONL/)
    }
  })
  for (const stream of ['stderr', 'stdout']) {
    await t.test('CLI 正常退出后，后代持有 ' + stream + ' 时及时判定结果', async () => {
      // 从收到回复开始计时，避免将机器负载下 CLI 和 MCP 探测的启动时间计入退出耗时。
      let repliedAt: number | undefined
      const result = await run('hold ' + stream, null, {
        onEvent(event) { if (event.kind === 'assistant') repliedAt = performance.now() },
      }).done
      assert.ok(repliedAt !== undefined && performance.now() - repliedAt < 2000, '不应等待后代自行退出')
      if (stream === 'stderr') assert.deepEqual(result, {ok: true, cancelled: false})
      else {
        assert.equal(result.ok, false)
        assert.equal(result.cancelled, false)
        assert.match(result.error!, /输出/)
      }
    })
  }
  await t.test('取消真实操作系统进程和其工具子进程', async () => {
    let notify!: (pid: number) => void
    const ready = new Promise<number>(resolve => { notify = resolve })
    const active = run('cancel', null, {
      onEvent(event) { if (event.kind === 'assistant') notify(Number(event.text)) }
    })
    const pid = await Promise.race([ready, active.done.then(() => { throw new Error('任务已提前退出') })])
    active.cancel()
    assert.deepEqual(await active.done, { ok: false, cancelled: true })
    let alive = true
    for (let n = 0; n < 20 && alive; n++) {
      try { process.kill(pid, 0); await sleep(50) } catch { alive = false }
    }
    assert.equal(alive, false, '工具子进程应随会话一起退出')
  })
})
