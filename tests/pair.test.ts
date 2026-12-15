import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { AgentResult } from '../server/agents.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexRun, startCodexWriteRun } from '../server/native.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import { pairActive, pairModelRetry, type PairRun } from '../shared/pair.ts'
import { pairStore } from '../server/pair-store.ts'
import type { PreviewSource } from '../shared/preview.ts'

const runtime = { name: 'fixture', installed: true, version: 'test' }
const writer = { agentId: 'codex', model: 'fixture-a', reasoningEffort: 'low' }
const reviewer = { ...writer, model: 'fixture-b' }
const approval = { writer, reviewer, confirmWrite: true, confirmReview: true, confirmRepair: true }
const pass = { verdict: 'pass', summary: '没有发现需要修复的问题。', findings: [] }
const changes = { verdict: 'changes', summary: '还需修改。',
  findings: [{ file: 'a.txt', problem: '缺少说明文字。', fix: '补充筛选条件的说明。' }] }
const timeout = { timeout: 60_000 }

// 全部场景共用一个临时项目，每次由真实审批接口创建新的两份独立工作区。
let temp: Awaited<ReturnType<typeof mkdtempDisposable>>
let project: string
before(async () => {
  temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'pr-'))
  project = join(temp.path, 'p')
  await mkdir(project)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = (...args: string[]) => promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], { cwd: project, windowsHide: true, env: { ...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } })
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(join(project, 'a.txt'), 'baseline\n')
  await writeFile(join(project, 'base.css'), 'body { color: green }\n')
  await git('add', '--', 'a.txt', 'base.css')
  await git('commit', '-m', 'base')
})
after(async () => { await temp?.remove() })

type Write = Parameters<typeof startCodexWriteRun>[0]
type Read = Parameters<typeof startCodexRun>[0]

async function fixture(t: TestContext) {
  const dataDir = join(temp.path, 'd')
  const desktopRoot = join(temp.path, 'w')
  const dbPath = join(dataDir, 'workspace.sqlite')
  const calls: { mode: 'write' | 'read'; input: Write | Read; finish(text: string, result?: AgentResult): void }[] = []
  const start = (mode: 'write' | 'read', input: Write | Read) => {
    const {promise, resolve} = Promise.withResolvers<AgentResult>()
    calls.push({mode, input, finish(text, result) {
      input.onEvent({kind: 'assistant', text})
      resolve(result ?? {ok: true, cancelled: false})
    }})
    return { done: promise, cancel() { resolve({ok: false, cancelled: true}) } }
  }
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime },
    models: [writer, reviewer, {model:'replacement'}].map(agent => ({model: agent.model, efforts: ['low']})),
    startWrite: input => start('write', input), startRun: input => start('read', input),
  })
  let store = new Store(dbPath)
  const open = () => createApp({store, defaultProjectPath: project, agents, dataDir, desktopRoot})
  let app = await open()
  const close = async () => { await app.close(); store.close() }
  t.after(close)
  const restart = async () => { await close(); store = new Store(dbPath); app = await open() }
  const post = (url: string, payload: object = {}) => app.inject({method: 'POST', url, payload})
  const created = await post('/api/projects/' + store.listProjects()[0].id + '/tasks',
    {title: '文字修改', goal: '增加筛选说明', acceptance: '保留已有说明'})
  assert.equal(created.statusCode, 201, created.body)
  const base = '/api/tasks/' + created.json<Task>().id
  const url = base + '/pair'
  const prepared = await post(base + '/approve')
  assert.equal(prepared.statusCode, 200, prepared.body)
  const workspace = (slot: 'A' | 'B') => prepared.json<Task>().workspaces.find(item => item.slot === slot)!.path
  const current = async () => {
    const response = await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<{pair: PairRun | null}>().pair
  }
  const run = async () => {
    const response = await post(url, approval)
    assert.equal(response.statusCode, 202, response.body)
    return response.json<{pair: PairRun}>().pair
  }
  let consumed = 0
  const next = async (mode: 'read' | 'write', model = (mode === 'write' ? writer : reviewer).model) => {
    while (!calls[consumed]) {
      const record = await current()
      assert.ok(pairActive(record?.stage), JSON.stringify(record))
      await delay(50)
    }
    const call = calls[consumed++]
    assert.equal(call.mode, mode)
    assert.equal(call.input.codexModel?.model, model)
    if (mode === 'write') assert.equal(call.input.cwd, workspace('A'))
    else {
      assert.equal((call.input as Read).nativeSessionId, null)
      assert.deepEqual(await readdir(call.input.cwd), [])
      assert.doesNotMatch(call.input.prompt, /private-write-summary/)
    }
    return call
  }
  const edit = async (text = 'draft') => {
    const call = await next('write')
    await writeFile(join(call.input.cwd, 'a.txt'), text + '\n')
    call.finish('private-write-summary')
    return call.input.prompt
  }
  const done = async () => {
    for (;;) {
      const record = await current()
      assert.ok(record)
      assert.equal(calls.length, consumed, '不应额外调用模型')
      if (!pairActive(record.stage)) {
        assert.ok(record.finishedAt)
        for (const path of [project, workspace('B')]) assert.equal(await readFile(join(path, 'a.txt'), 'utf8'), 'baseline\n')
        return record
      }
      await delay(50)
    }
  }
  const archive = (hash: string) => app.inject(url + '/archive/' + hash)
  const preview = (query = '') => app.inject(url + '/preview' + query)
  return {base, url, workspace, post, current, run, next, edit, done, restart, calls, archive, preview, dataDir}
}

const rejected = (model: string) => ({ok:false, cancelled:false, error:JSON.stringify({
  type:'error', status:400, error:{type:'invalid_request_error', code:'model_not_found',
    message:"The '" + model + "' model is not supported when using Codex with a ChatGPT account.",
    subreason:'model_not_in_accessible_catalog'},
})})

test('账号拒绝 A 后可明确换模型重开，核对授权和执行编号，保留失败记录，重复提交只调用一次', timeout, async t => {
  const {url, post, run, next, done, restart, calls, dataDir} = await fixture(t)
  const initial = await run()
  const first = await next('write')
  first.finish('', rejected(writer.model))
  const failed = await done()
  assert.ok(pairModelRetry(failed))
  assert.equal(calls.length, 1)
  const retry = {...approval, retryRunId:initial.id, writer:{...writer, model:'replacement'}}
  await restart()
  assert.equal((await post(url, {...retry, confirmRepair:false})).statusCode, 400)
  for (const body of [approval, {...retry,retryRunId:'old'}, {...retry,retryRunId:undefined},
    {...retry, reviewer:writer}, {...retry, writer}]) assert.equal((await post(url, body)).statusCode, 409)
  assert.equal(calls.length, 1)
  const attempts = await Promise.all([post(url, retry), post(url, retry)])
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [202,409])
  const second = await next('write','replacement')
  assert.equal(second.input.prompt, first.input.prompt)
  await writeFile(join(second.input.cwd, 'a.txt'), 'fixed\n')
  second.finish('已修改')
  const review = await next('read')
  review.finish(JSON.stringify(pass))
  const result = await done()
  assert.equal(result.stage,'passed')
  assert.notEqual(result.id,initial.id)
  assert.equal(result.rejectedAttempts?.length,1)
  assert.equal(result.rejectedAttempts?.[0].id,initial.id)
  assert.equal(result.rejectedAttempts?.[0].error,failed.error)
  assert.equal((await post(url, retry)).statusCode,409)
  const recent = pairStore(dataDir).recentRefusals(0)
  assert.equal(recent.find(item => item.id === initial.id)?.writer.model,writer.model)
  assert.equal(calls.length,3)
})

test('账号拒绝后，副本出现手工改动则换模型也不写入', timeout, async t => {
  const {url, post, run, next, done, calls, workspace, current} = await fixture(t)
  const initial = await run()
  const first = await next('write')
  first.finish('', rejected(writer.model))
  await done()
  const file = join(workspace('A'),'a.txt')
  await writeFile(file,'keep my edit')
  const result = await post(url,{...approval,retryRunId:initial.id,writer:{...writer,model:'replacement'}})
  assert.equal(result.statusCode,409)
  assert.equal((await current())?.id,initial.id)
  assert.equal(await readFile(file,'utf8'),'keep my edit')
  assert.equal(calls.length,1)
})

test('B 的账号拒绝不会让 A 重新执行，也不掩盖已完成的修改', timeout, async t => {
  const {url, post, run, edit, next, done, calls} = await fixture(t)
  const initial = await run()
  await edit()
  const review = await next('read')
  review.finish('',rejected(reviewer.model))
  const result = await done()
  assert.equal(result.stage,'failed')
  assert.equal(result.rounds.length,1)
  assert.match(result.error!,/fixture-b/)
  assert.ok(!pairModelRetry(result))
  assert.equal((await post(url,{...approval,retryRunId:initial.id,reviewer:writer})).statusCode,409)
  assert.equal(calls.length,2)
})

test('双人协作先核对全部授权和模型，拒绝重复启动、竞赛和交接，首次通过可重启查阅', timeout, async t => {
  const {base, url, post, current, next, edit, done, restart, calls, preview} = await fixture(t)
  assert.equal(await current(), null)
  for (const key of ['confirmWrite', 'confirmReview', 'confirmRepair']) {
    const body: Record<string, unknown> = {...approval}
    delete body[key]
    assert.equal((await post(url, body)).statusCode, 400)
  }
  assert.equal((await post(url, {...approval, reviewer: {...reviewer, model: 'missing'}})).statusCode, 400)
  assert.equal(calls.length, 0)
  assert.equal(await current(), null)
  const both = await Promise.all([post(url, approval), post(url, approval)])
  assert.deepEqual(both.map(response => response.statusCode).sort(), [202, 409])
  assert.equal((await post(base + '/competition', {confirmWrite: true})).statusCode, 409)
  assert.equal((await post(base + '/handoffs', {target: 'both', text: '新要求', expectedRevision: 0})).statusCode, 409)
  await edit()
  const review = await next('read')
  assert.match(review.input.prompt, /baseline/)
  assert.match(review.input.prompt, /draft/)
  review.finish(JSON.stringify(pass))
  const result = await done()
  assert.equal(result.stage, 'passed', result.error)
  assert.deepEqual(result.rounds.map(r => r.review), [pass])
  assert.match(result.rounds[0].snapshotHash, /^[0-9a-f]{64}$/)
  await restart()
  assert.deepEqual(await current(), result)
  assert.equal((await preview()).statusCode, 409, '纯文本改动没有静态网页')
  assert.equal((await post(url, approval)).statusCode, 409)
  assert.equal((await post(base + '/competition', {confirmWrite: true})).statusCode, 409)
  assert.equal(calls.length, 2)
})

test('双人协作只读预览仅展示最新一轮核对过的网页和基准样式，副本变化后拒绝打开', timeout, async t => {
  const {run, next, edit, done, workspace, calls, preview, restart} = await fixture(t)
  assert.equal((await preview()).statusCode, 409)
  assert.equal((await preview('?path=index.html')).statusCode, 400)
  const file = join(workspace('A'), 'index.html')
  const html = '<link rel="stylesheet" href="base.css"><h1>已修复</h1>'
  await run()
  await writeFile(file, '<h1>初版</h1>')
  await edit()
  const first = await next('read')
  assert.equal((await preview()).statusCode, 409, '审查期间不能提前预览')
  first.finish(JSON.stringify(changes))
  const repair = await next('write')
  await writeFile(file, html)
  repair.finish('修改完成')
  const last = await next('read')
  last.finish(JSON.stringify(pass))
  const result = await done()
  assert.equal(result.stage, 'passed', result.error)
  assert.equal(result.rounds.length, 2)
  await restart()
  const response = await preview()
  assert.equal(response.statusCode, 200, response.body)
  const {item} = response.json<{item: PreviewSource}>()
  assert.deepEqual(item, {candidateId: result.id, executionId: result.id, slot: 'A', snapshotHash: result.rounds[1].snapshotHash,
    entry: 'index.html', html, styles: {'base.css': 'body { color: green }\n'}, images: {}})
  await writeFile(file, '<h1>外部修改</h1>')
  const stale = await preview()
  assert.equal(stale.statusCode, 409)
  assert.doesNotMatch(stale.body, /外部修改/)
  await writeFile(file, html)
  assert.equal((await preview()).statusCode, 200, '核验失败后释放预览锁')
  assert.equal(calls.length, 4)
})

for (const repaired of [true, false]) {
  test('B 没看出问题时也会按本机报告修一次，再测' + (repaired ? '通过' : '仍失败'), timeout, async t => {
    const {run, next, done, calls, restart, current} = await fixture(t)
    await run()
    const first = await next('write')
    const path = join(first.input.cwd, 'settings.json')
    await writeFile(path, '{"theme":}')
    first.finish('done')
    ;(await next('read')).finish(JSON.stringify(pass))
    const fix = await next('write')
    assert.match(fix.input.prompt, /settings\.json/)
    assert.match(fix.input.prompt, /语法|格式/)
    assert.doesNotMatch(fix.input.prompt, /"theme"/)
    await writeFile(path, repaired ? '{"theme":"light"}' : '{"theme":"light",}')
    fix.finish('done')
    ;(await next('read')).finish(JSON.stringify(pass))
    const result = await done()
    assert.equal(calls.length,4)
    assert.equal(result.stage, repaired ? 'passed' : 'attention')
    assert.deepEqual(result.rounds.map(r => r.localReport?.checks.find(c => c.id === 'syntax')?.status),
      ['fail', repaired ? 'pass' : 'fail'])
    for (const r of result.rounds) assert.equal(r.localReport?.snapshotHash, r.snapshotHash)
    await restart()
    assert.deepEqual(await current(), result)
  })
}

for (const verdict of [pass, changes]) {
  test('双人协作仅修复一次，独立复审结论为 ' + verdict.verdict, timeout, async t => {
    const {run, edit, next, done, archive} = await fixture(t)
    await run()
    await edit()
    const first = await next('read')
    first.finish(JSON.stringify(changes))
    assert.match(await edit('repaired'), /补充筛选条件的说明/)
    const second = await next('read')
    assert.notEqual(second.input.cwd, first.input.cwd)
    assert.match(second.input.prompt, /repaired/)
    second.finish(JSON.stringify(verdict))
    const result = await done()
    assert.equal(result.stage, verdict === pass ? 'passed' : 'attention', result.error)
    assert.deepEqual(result.rounds.map(r => r.review), [changes, verdict])
    assert.notEqual(result.rounds[0].snapshotHash, result.rounds[1].snapshotHash)
    assert.match(result.rounds[0].files[0].patch, /draft/)
    assert.match(result.rounds[1].files[0].patch, /repaired/)
    // 修复后仍能下载初版，下载不能随当前工作区内容漂移。
    for (const [index, round] of result.rounds.entries()) {
      assert.ok(round.archiveHash)
      const response = await archive(round.archiveHash)
      assert.equal(response.statusCode, 200)
      assert.equal(createHash('sha256').update(response.rawPayload).digest('hex'), round.archiveHash)
      assert.ok(response.rawPayload.includes(index === 0 ? 'draft\n' : 'repaired\n'))
    }
    assert.equal((await archive('0'.repeat(64))).statusCode, 404)
  })
}

const lateExit = {ok: false, cancelled: false, exitTimedOut: true, error:'Codex 已返回结果，但进程在 30 秒内未正常退出。'} as const

test('A 收尾超时，已核对的修改仍可送审，记录原因且不额外消耗调用', timeout, async t => {
  const {run, next, done, calls, restart, current} = await fixture(t)
  await run()
  const a = await next('write')
  await writeFile(join(a.input.cwd, 'a.txt'), 'new change\n')
  a.finish('已完成', lateExit)
  const b = await next('read')
  assert.match(b.input.prompt, /new change/)
  b.finish(JSON.stringify(pass))
  const pair = await done()
  assert.equal(pair.stage, 'passed')
  assert.equal(pair.rounds[0].exitTimedOut, true)
  assert.equal(calls.length, 2)
  await restart()
  assert.deepEqual(await current(), pair)
})

test('收尾超时但没有文件改动，不交给 B 审查', timeout, async t => {
  const {run, next, done} = await fixture(t)
  await run()
  const a = await next('write')
  a.finish('已回复', lateExit)
  const pair = await done()
  assert.equal(pair.stage, 'failed')
  assert.match(pair.error!, /收尾超时.*没有可审查的改动/)
  assert.deepEqual(pair.rounds, [])
})

test('只有同样的错误提示无法触发自动复核', timeout, async t => {
  const {run, next, done} = await fixture(t)
  await run()
  const a = await next('write')
  await writeFile(join(a.input.cwd, 'a.txt'), 'unverified change\n')
  a.finish('已回复', {...lateExit, exitTimedOut: undefined})
  assert.equal((await done()).stage, 'failed')
})

test('双人协作取消必须匹配执行编号，停止 A 后不再调用 B', timeout, async t => {
  const {run, url, post, next, done} = await fixture(t)
  const pair = await run()
  await next('write')
  assert.equal((await post(url + '/cancel', {runId: pair.taskId})).statusCode, 409)
  assert.equal((await post(url + '/cancel', {runId: pair.id})).statusCode, 200)
  assert.equal((await done()).stage, 'cancelled')
})

test('双人协作审查途中 A 文件被修改，旧结论不得触发修复或通过', timeout, async t => {
  const {run, edit, next, workspace, done} = await fixture(t)
  await run()
  await edit()
  const review = await next('read')
  const path = join(workspace('A'), 'a.txt')
  await writeFile(path, 'external change\n')
  review.finish(JSON.stringify(changes))
  const result = await done()
  assert.equal(result.stage, 'failed', result.error)
  assert.equal(await readFile(path, 'utf8'), 'external change\n')
})

test('双人协作拒绝自相矛盾的审查结论，不能当作通过或启动修复', timeout, async t => {
  const {run, edit, next, done} = await fixture(t)
  await run()
  await edit()
  const review = await next('read')
  review.finish(JSON.stringify({...changes, verdict: 'pass'}))
  assert.equal((await done()).stage, 'failed')
})
