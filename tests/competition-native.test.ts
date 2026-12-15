import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startCodexWriteRun, type NativeEvent } from '../server/native.ts'

// 测试 CLI 是普通子进程，按真实 JSONL 格式发事件。工作台仍经过完整的启动和取消流程。
const fakeCli = `
import { randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const emit = value => console.log(JSON.stringify(value))
if (args.includes('mcp')) { emit([{name:'sample', enabled:true}]); process.exit(0) }
if (args.includes('sandbox')) {
  if (existsSync('sandbox-off')) { console.error('sandbox unavailable'); process.exit(2) }
  console.log('workspace-sandbox-ready'); process.exit(0)
}
let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
writeFileSync('invocation.json', JSON.stringify({ args, prompt, cwd:process.cwd() }))
emit({type:'thread.started',thread_id:randomUUID()})
emit({type:'turn.started'})
if (prompt === 'wait') await new Promise(resolve => setTimeout(resolve, 20_000))
if (prompt === 'incomplete') process.exit(0)
if (prompt.startsWith('verify ')) {
  const tool = {type:'command_execution',id:'tool-1',command:'check'}
  emit({type:'item.started',item:tool})
  if (prompt !== 'verify unfinished') emit({type:'item.completed',item:{...tool,exit_code:0}})
  const events = [
    {type:'item.completed',item:{type:'agent_message',text:'已生成示例。'}},
    {type:'turn.completed',usage:{input_tokens:10,output_tokens:25}},
  ]
  if (prompt === 'verify late error') events.push({type:'error',message:'late failure'})
  const tail = prompt === 'verify truncated' ? '{"type":' : ''
  process.stdout.write(events.map(event => JSON.stringify(event) + '\\n').join('') + tail)
  if (prompt === 'verify nonzero') process.exitCode = 1
  else await new Promise(resolve => setTimeout(resolve, 20_000))
  process.exit(process.exitCode || 0)
}
emit({type:'item.completed',item:{type:'command_execution',command:'node --test token=examplevalue',exit_code:0}})
emit({type:'item.completed',item:{type:'command_execution',command:'not finished',exit_code:null}})
const usage = prompt === 'no usage' ? undefined : {input_tokens:10,cached_input_tokens:0,output_tokens:25}
emit({type:'turn.completed',usage})
if (prompt === 'stuck after completion') await new Promise(resolve => setTimeout(resolve, 20_000))
`

test('并行实现的原生单次写入执行', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-write-run-'))
  const exe = join(dir, 'fixture.mjs')
  await writeFile(exe, fakeCli)
  const previous = process.env.AGENT_WORKSPACE_CODEX_PATH
  process.env.AGENT_WORKSPACE_CODEX_PATH = exe
  t.after(async () => {
    if (previous === undefined) delete process.env.AGENT_WORKSPACE_CODEX_PATH
    else process.env.AGENT_WORKSPACE_CODEX_PATH = previous
    await rm(dir, { recursive: true, force: true })
  })
  function run(prompt: string, onEvent: (event: NativeEvent) => void = () => {}, onUsage?: () => void) {
    const ids: string[] = []
    const commands: { command: string; exitCode: number }[] = []
    const usages: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }[] = []
    return {
      ...startCodexWriteRun({
        cwd: dir, prompt, codexModel: { model:'sample-model', reasoningEffort:'low' },
        onSessionId: id => ids.push(id), onEvent,
        onCommand: value => commands.push(value), onUsage: value => { usages.push(value); onUsage?.() },
      }), ids, commands, usages,
    }
  }
  await t.test('固定工作目录和权限、通过 stdin 发任务、分别创立线程，保留命令与用量', async () => {
    const prompt = '修改示例文件\n--add-dir D:/ignored'
    const first = run(prompt)
    assert.deepEqual(await first.done, {ok:true, cancelled:false})
    const invocation = JSON.parse(await readFile(join(dir, 'invocation.json'), 'utf8'))
    assert.equal(invocation.prompt, prompt)
    assert.equal(invocation.cwd, dir)
    const args: string[] = invocation.args
    assert.equal(args[args.indexOf('--cd') + 1], dir)
    assert.equal(args[args.indexOf('-a') + 1], 'never')
    const codeModeHost = args.indexOf('code_mode_host')
    assert.equal(args[codeModeHost - 1], '--enable')
    assert.equal(args[args.indexOf('--model') + 1], 'sample-model')
    assert.ok(args.slice(0, args.indexOf('exec')).includes('model_reasoning_effort="low"'))
    assert.ok(!args.slice(args.indexOf('exec')).includes('-c'))
    const selection = args.find(value => value.startsWith('default_permissions='))!
    const profile = JSON.parse(selection.slice('default_permissions='.length))
    const policy = args.find(value => value.startsWith('permissions.' + profile + '='))!
    for (const rule of ['extends=":workspace"', '":root"="deny"', '":minimal"="read"',
      '":tmpdir"="deny"', '":slash_tmp"="deny"', 'network={enabled=false}']) assert.ok(policy.includes(rule), rule)
    for (const value of ['--no-daemon', 'mcp_servers.sample.enabled=false', 'web_search="disabled"']) {
      assert.ok(args.includes(value), value)
    }
    if (process.platform === 'win32') {
      assert.ok(args.includes('prefer_mxc'))
      assert.ok(policy.includes(JSON.stringify(process.execPath) + '="read"'))
    }
    for (const flag of ['--sandbox', '--add-dir', '--ignore-rules', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', 'resume']) {
      assert.ok(!args.includes(flag))
    }
    assert.deepEqual(first.commands, [{ command:'node --test token=[redacted]', exitCode:0 }])
    assert.deepEqual(first.usages, [{ inputTokens:10, outputTokens:25, cachedInputTokens:0 }])
    const second = run('no usage')
    assert.equal((await second.done).ok, true)
    assert.equal(first.ids.length, 1)
    assert.equal(second.ids.length, 1)
    assert.notEqual(first.ids[0], second.ids[0])
    assert.deepEqual(second.usages, [])
  })
  await t.test('缺少完成事件的零退出不能记为成功', async () => {
    assert.match((await run('incomplete').done).error!, /完整/)
  })
  await t.test('已启动的写入任务可以取消', async () => {
    let notify!: () => void
    const started = new Promise<void>(resolve => { notify = resolve })
    const active = run('wait', e => { if (e.kind === 'info') notify() })
    await Promise.race([started, active.done.then(() => { throw new Error('任务提前结束') })])
    active.cancel()
    assert.deepEqual(await active.done, { ok:false, cancelled:true })
  })
  await t.test('达到十五分钟上限即终止写入进程', async sub => {
    sub.mock.timers.enable({ apis:['setTimeout'] })
    let notify!: () => void
    const started = new Promise<void>(resolve => { notify = resolve })
    const active = run('wait', e => { if (e.kind === 'info') notify() })
    await Promise.race([started, active.done.then(() => { throw new Error('任务提前结束') })])
    sub.mock.timers.tick(15 * 60 * 1000)
    assert.match((await active.done).error!, /超过 15 分钟/)
  })
  await t.test('已收到完成事件但进程不退出，限时停止且不能视作成功', async sub => {
    sub.mock.timers.enable({ apis:['setTimeout'] })
    const complete = Promise.withResolvers<void>()
    const active = run('stuck after completion', undefined, complete.resolve)
    await Promise.race([complete.promise, active.done.then(() => { throw new Error('未收到完成事件') })])
    sub.mock.timers.tick(30_000)
    const result = await active.done
    assert.equal(result.ok, false)
    assert.equal(result.cancelled, false)
    assert.match(result.error!, /已返回.*未正常退出/)
    assert.equal(result.exitTimedOut, undefined)
    assert.equal(active.usages.length, 1)
  })
  for (const scenario of ['complete', 'unfinished', 'truncated', 'cancel']) {
    await t.test('写入收尾超时仅在结果完整、停树成功且未取消时交给本机复核 · ' + scenario, async sub => {
      sub.mock.timers.enable({ apis:['setTimeout'] })
      const complete = Promise.withResolvers<void>()
      const active = run('verify ' + scenario, undefined, complete.resolve)
      await Promise.race([complete.promise, active.done.then(() => { throw new Error('未收到完成事件') })])
      sub.mock.timers.tick(30_000)
      if (scenario === 'cancel') active.cancel()
      const result = await active.done
      assert.equal(result.ok, false)
      assert.equal(result.cancelled, scenario === 'cancel')
      assert.equal(result.exitTimedOut, scenario === 'complete' ? true : undefined, result.error)
      if (scenario === 'complete') assert.equal(result.error, 'Codex 已返回结果，但进程在 30 秒内未正常退出。')
      if (scenario === 'truncated') assert.match(result.error!, /JSONL/)
    })
  }
  await t.test('完整回合后的自然非零退出或迟到报错不触发本机复核', async () => {
    for (const scenario of ['nonzero', 'late error']) {
      const result = await run('verify ' + scenario).done
      assert.equal(result.ok, false)
      assert.equal(result.exitTimedOut, undefined)
      assert.match(result.error!, scenario === 'nonzero' ? /异常退出/ : /late failure/)
    }
  })
  if (process.platform === 'win32') {
    await t.test('原生 Windows 沙盒不可用即停止，保留上一次执行记录', async () => {
      const last = await readFile(join(dir, 'invocation.json'), 'utf8')
      await writeFile(join(dir, 'sandbox-off'), '')
      const failed = run('must not start')
      assert.match((await failed.done).error!, /Windows 写入沙盒未就绪/)
      assert.deepEqual(failed.ids, [])
      assert.equal(await readFile(join(dir, 'invocation.json'), 'utf8'), last)
    })
  }
})
