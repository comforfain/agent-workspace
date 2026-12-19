import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexRun } from '../server/native.ts'
import { Store } from '../server/store.ts'
import { taskKey } from '../server/task-key.ts'
import type { Task } from '../server/task-store.ts'
import { inProgress, type AutomaticStatus } from '../shared/automatic.ts'
import { previewVersion, type PreviewResponse, type PreviewSource } from '../shared/preview.ts'

const runtime = { name: 'fixture', installed: true, version: 'test' }
const requestPath = (projectId: string, requestId: string) => '/api/projects/' + projectId + '/automatic-requests/' + requestId
const answer = { choice: 'B', reason: '使用了语义化控件。', caution: '请复核窄屏布局。' }
const component = (name: string) => 'import {useState} from "react";export default function Preview() { ' +
  'const [n,setN]=useState(0); return <button onClick={()=>setN(n+1)}>阅读计划 ' + name + ' {n}</button> }'

type Mode = 'normal' | 'broken' | 'holdWrite' | 'holdAdvice' | 'drift' | 'unsafeB' | 'unsafeBoth' |
  'repairB' | 'stillBroken' | 'holdRepair'

function generatedPage(mode: Mode, slot: string, repairing: boolean) {
  const error = 'export default function Preview() {return <button onClick={()=>{throw Error()}}>试用</button>}'
  const empty = 'import {useState} from "react"; export default function Preview() {' +
    'const [hide,setHide]=useState(false); return hide ? null : <button onClick={()=>setHide(true)}>隐藏</button> }'
  if (mode === 'repairB') {
    if (slot === 'A') return 'export default function Preview() {return <button onClick={()=>{}}>重置</button>}'
    return repairing ? component('修复版') : error
  }
  if (mode === 'stillBroken') {
    // 两个缺陷在复验时交换位置，防止误用首轮报告。
    if (slot === 'A') return repairing ? error : empty
    return repairing ? empty : error
  }
  if (mode === 'unsafeBoth' || (mode === 'unsafeB' && slot === 'B')) return error
  if ((mode === 'broken' || mode === 'holdRepair') && slot === 'B') {
    return 'export default function Preview() { throw Error("private-render-error") }'
  }
  return component(slot)
}

async function fixture(t: TestContext, mode: Mode = 'normal') {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-auto-'))
  const project = join(temp.path, 'repo')
  const dataDir = join(temp.path, 'data')
  const desktopRoot = join(temp.path, 'desktop')
  const store = new Store(':memory:')
  let app: Awaited<ReturnType<typeof createApp>>
  t.after(async () => {
    await app?.close()
    store.close()
    await temp.remove()
  })
  await mkdir(project)
  await mkdir(dataDir)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], { cwd: project, windowsHide: true, env: { ...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } })).stdout.trim()
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(join(project, 'base.md'), 'private-unchanged-text')
  await git('add', '--', 'base.md')
  await git('commit', '-m', 'baseline')
  const head = await git('rev-parse', 'HEAD')
  const projectId = store.addProject(project).id
  const writes: string[] = []
  const reviews: Parameters<typeof startCodexRun>[0][] = []
  const cancelled: string[] = []
  const hold = (cwd: string) => {
    const { promise, resolve } = Promise.withResolvers<{ ok: boolean; cancelled: boolean }>()
    return { done: promise, cancel() { cancelled.push(cwd); resolve({ ok: false, cancelled: true }) } }
  }
  // 仅替换模型传输。工作树、差异、组件编译与首帧检查均走实际实现。
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime }, codexModel: { model: 'fixture-model', reasoningEffort: 'low' },
    models: [{ model: 'fixture-b', efforts: ['medium'] }],
    startWrite(input) {
      const repairing = writes.includes(input.cwd)
      writes.push(input.cwd)
      if (mode === 'holdWrite' || (mode === 'holdRepair' && repairing)) return hold(input.cwd)
      const slot = store.tasks.list(projectId)[0].workspaces.find(w => w.path === input.cwd)!.slot
      const source = generatedPage(mode, slot, repairing)
      const done = (async () => {
        await writeFile(join(input.cwd, 'Preview.tsx'), source)
        if (mode === 'drift' && slot === 'B') {
          const task = store.tasks.list(projectId)[0]
          const deadline = Date.now() + 15_000
          while (!store.competitions.get(task.id)?.lanes.find(lane => lane.slot === 'A')?.finishedAt) {
            assert.ok(Date.now() < deadline, '等待 A 完成超时')
            await delay(50)
          }
          const first = task.workspaces.find(w => w.slot === 'A')!
          await writeFile(join(first.path, 'Preview.tsx'), component('后来替换的内容'))
        }
        return { ok: true, cancelled: false }
      })()
      return { done, cancel() {} }
    },
    startRun(input) {
      reviews.push(input)
      if (mode === 'holdAdvice') return hold(input.cwd)
      input.onEvent({ kind: 'assistant', text: JSON.stringify(answer) })
      return { done: Promise.resolve({ ok: true, cancelled: false }), cancel() {} }
    },
  })
  app = await createApp({ store, defaultProjectPath: project, agents, dataDir, desktopRoot })
  const body = { requestId: randomUUID(), goal: '做一个阅读计划页面', assignments: {
    A: { agentId: 'codex' }, B: { agentId: 'codex', model: 'fixture-b', reasoningEffort: 'medium' } },
    confirmWorkspaces: true, confirmWrite: true, confirmCheck: true, confirmAdvice: true }
  const post = (payload: Record<string, unknown> = body) =>
    app.inject({ method: 'POST', url: '/api/projects/' + projectId + '/automatic', payload })
  async function start(confirmRepair?: boolean) {
    const response = await post({ ...body, confirmRepair })
    assert.equal(response.statusCode, 202, response.body)
    const { taskId } = response.json<{ taskId: string }>()
    assert.ok(taskId)
    return taskId
  }
  async function waitFor(id: string, ready: () => boolean = () => false) {
    const deadline = Date.now() + 45_000
    while (true) {
      const response = await app.inject('/api/tasks/' + id)
      assert.equal(response.statusCode, 200, response.body)
      const task = response.json<Task & { automatic: AutomaticStatus }>()
      assert.ok(task.automatic, response.body)
      if (!inProgress(task.automatic) || ready()) return task
      assert.ok(Date.now() < deadline, '自动协作超时，最后状态为 ' + task.automatic.stage)
      await delay(50)
    }
  }
  async function preview(id: string) {
    const response = await app.inject('/api/tasks/' + id + '/preview')
    assert.equal(response.statusCode, 200, response.body)
    return response.json<PreviewResponse>()
  }
  return { app, store, git, head, projectId, body, post, start, waitFor, preview, writes, reviews, cancelled }
}

test('自动协作在建任务前核对全部授权和两路配置', { timeout: 60_000 }, async t => {
  const { body, post, store, projectId, writes, reviews } = await fixture(t)
  for (const field of ['confirmWorkspaces', 'confirmWrite', 'confirmCheck', 'confirmAdvice']) {
    const response = await post({ ...body, [field]: undefined })
    assert.equal(response.statusCode, 400, field + ' ' + response.body)
  }
  const { A, B } = body.assignments
  for (const patch of [{ requestId: '../invalid' }, { goal: '  ' }, { extra: true }, { requestId: undefined },
    { confirmRepair: 'true' }, { confirmRepair: 1 }, { confirmRepair: null }]) {
    assert.equal((await post({ ...body, ...patch })).statusCode, 400)
  }
  assert.equal((await post({ ...body, goal: 'password=sample-fixture-only' })).statusCode, 409)
  const rejected = await post({ ...body, assignments: { A, B: { ...B, model: 'unknown-model' } } })
  assert.equal(rejected.statusCode, 400, rejected.body)
  assert.deepEqual(store.tasks.list(projectId), [])
  assert.deepEqual([writes.length, reviews.length], [0, 0])
})

test('网页请求按项目和入口只读找回，重开数据库不创建任务、副本或调用助手', async t => {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-auto-lookup-'))
  const dataDir = join(temp.path, 'data')
  const desktopRoot = join(temp.path, 'worktrees')
  let calls = 0
  const reject = (): never => { calls++; assert.fail('查找请求不能调用模型') }
  const agents = nativeAgents({runtimes:{codex:runtime, antigravity:runtime}, startRun:reject, startWrite:reject})
  async function open() {
    const store = new Store(join(dataDir, 'workspace.sqlite'))
    const app = await createApp({store, agents, dataDir, desktopRoot})
    return {store, app, close:async () => { await app.close(); store.close() }}
  }
  let service = await open()
  t.after(async () => { await service.close(); await temp.remove() })
  // 原目录不可用时仍能查到已经保存的编号，不需要启动 Git 或恢复原副本。
  const project = service.store.addProject(join(temp.path, '原项目'))
  const other = service.store.addProject(join(temp.path, '其他项目'))
  const requestId = randomUUID()
  const get = (id: string, key: string = requestId) => service.app.inject(requestPath(id,key))
  async function lookup(id: string, expected: string | null, key: string = requestId) {
    const response = await get(id,key)
    assert.equal(response.statusCode,200,response.body)
    assert.equal(response.headers['cache-control'],'no-store')
    assert.deepEqual(response.json(),{taskId:expected})
  }
  assert.equal((await get(randomUUID())).statusCode,404)
  for (const invalid of ['invalid', 'AABBCCDD-1111-4222-8333-123456789abc', requestId.replaceAll('-','')]) {
    assert.equal((await get(project.id,invalid)).statusCode,400)
  }
  await lookup(project.id,null)
  assert.deepEqual(service.store.tasks.list(project.id),[])
  const save = (id: string, key: string) => service.store.tasks.create(id,'阅读计划','制作页面','可查看','a'.repeat(40),'main',key)
  const manual = save(project.id,taskKey('manual',project.id,requestId))
  await lookup(project.id,null)
  const automatic = save(project.id,taskKey('automatic',project.id,requestId))
  await lookup(other.id,null)
  await lookup(project.id,null,randomUUID())
  // 即使旧数据里有编号对应另一项目的异常记录，也不能返回该任务。
  const misplacedKey = randomUUID()
  const misplaced = save(other.id,taskKey('automatic',project.id,misplacedKey))
  await lookup(project.id,null,misplacedKey)
  await lookup(project.id,automatic.id)
  await service.close()
  service = await open()
  await Promise.all([lookup(project.id,automatic.id),lookup(project.id,automatic.id),lookup(other.id,null)])
  assert.deepEqual(service.store.tasks.list(project.id),[automatic,manual])
  assert.deepEqual(service.store.tasks.list(other.id),[misplaced])
  assert.equal(calls,0)
  for (const path of [project.path,other.path,desktopRoot,join(dataDir,'worktrees')]) assert.equal(existsSync(path),false)
})

test('同一授权只生成两版、检查首帧并只读点评一次，改动后建议失效', { timeout: 60_000 }, async t => {
  const { app, body, start, post, store, projectId, waitFor, preview, writes, reviews, git, head } = await fixture(t)
  const id = await start()
  assert.equal(id,taskKey('automatic',projectId,body.requestId))
  async function retry() {
    const saved = await app.inject(requestPath(projectId,body.requestId))
    assert.equal(saved.statusCode,200,saved.body)
    assert.deepEqual(saved.json(),{taskId:id})
    const response = await post()
    assert.ok([200, 202].includes(response.statusCode), response.body)
    assert.equal(response.json().taskId, id)
  }
  await retry()
  const task = await waitFor(id)
  assert.equal(task.automatic.stage, 'complete', task.automatic.message)
  await retry()
  assert.deepEqual(store.tasks.list(projectId).map(task => task.id), [id])
  assert.deepEqual([...writes].sort(), task.workspaces.map(w => w.path).sort())
  const { items, automatic } = await preview(id)
  assert.ok(automatic)
  assert.equal(automatic.version, previewVersion(items))
  assert.deepEqual(automatic.checks.map(check => [check.slot, check.ok]), [['A', true], ['B', true]])
  assert.ok(automatic.checks.every(check => check.detail.trim()))
  assert.deepEqual(automatic.advice, { ...answer, runId: automatic.version, model: 'fixture-model' })
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].nativeSessionId, null)
  assert.equal(existsSync(reviews[0].cwd), false)
  assert.doesNotMatch(reviews[0].prompt, /private-unchanged-text|aw-auto-/)
  const requested = JSON.parse(reviews[0].prompt.split('\n').at(-1)!)
  for (const candidate of requested.candidates) {
    assert.deepEqual(candidate.trials, [{kind:'button', ordinal:1, outcome:'changed'}])
  }
  for (const slot of ['A', 'B']) assert.ok(reviews[0].prompt.includes('阅读计划 ' + slot))
  const round = store.competitions.get(id)!
  assert.equal(round.review, undefined)
  assert.equal(round.acceptance, undefined)
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
  await writeFile(join(task.workspaces[0].path, 'Preview.tsx'), component('新版本'))
  const updated = await preview(id)
  assert.notEqual(previewVersion(updated.items), automatic.version)
  assert.equal(updated.automatic, undefined)
  assert.deepEqual([writes.length, reviews.length], [2, 1])
})

test('A 先完成后被外部改写，即使文件名相同也不得发送点评', { timeout: 60_000 }, async t => {
  const { start, waitFor, reviews } = await fixture(t, 'drift')
  const task = await waitFor(await start())
  assert.equal(task.automatic.stage, 'attention')
  assert.match(task.automatic.message!, /内容已变化/)
  assert.equal(reviews.length, 0)
})

for (const mode of ['unsafeB', 'unsafeBoth'] as const) {
  test(mode === 'unsafeBoth' ? '两版点击都报错时不发起比较' : '点评选中点击报错的一版时丢弃建议，保留实际观察',
    {timeout: 60_000}, async t => {
      const { start, waitFor, reviews, preview, writes } = await fixture(t, mode)
      const task = await waitFor(await start(mode === 'unsafeB' ? false : undefined))
      assert.equal(task.automatic.stage, 'attention')
      const result = (await preview(task.id)).automatic!
      assert.equal(writes.length, 2)
      assert.equal(result.beforeRepair, undefined)
      assert.deepEqual(result.checks.map(item => item.trials[0].outcome),
        [mode === 'unsafeBoth' ? 'error' : 'changed', 'error'])
      assert.equal(reviews.length, mode === 'unsafeBoth' ? 0 : 1)
      assert.equal(result.advice, undefined)
    })
}

test('任一版首帧渲染失败，保留分版检查结果且不调用点评模型', { timeout: 60_000 }, async t => {
  const { start, waitFor, preview, reviews, writes } = await fixture(t, 'broken')
  const id = await start()
  const { automatic } = await waitFor(id)
  assert.equal(automatic.stage, 'attention', automatic.message)
  const result = (await preview(id)).automatic
  assert.ok(result)
  assert.deepEqual(result.checks.map(check => [check.slot, check.ok]), [['A', true], ['B', false]])
  assert.doesNotMatch(JSON.stringify(result), /private-render-error/)
  assert.equal(result.advice, undefined)
  assert.deepEqual([writes.length, reviews.length], [2, 0])
})

test('仅修复点击报错的 B，保留原版可试用，A 点重置未见变化不重写，点评只读复验版本', { timeout: 60_000 }, async t => {
  const { app, store, start, waitFor, preview, writes, reviews, post, body, git, head } = await fixture(t, 'repairB')
  const id = await start(true)
  const task = await waitFor(id)
  assert.equal(task.automatic.stage, 'complete', task.automatic.message)
  const retry = await post({ ...body, confirmRepair: true })
  assert.equal(retry.json().taskId, id)
  const round = store.competitions.get(id)!
  const a = round.candidates.find(c => c.slot === 'A')!
  const b = round.candidates.find(c => c.slot === 'B')!
  assert.deepEqual([...writes].sort(), [a.path, b.path, b.path].sort())
  assert.equal(a.executions.length, 1)
  assert.deepEqual(b.executions.map(e => [e.model, e.reasoningEffort, e.status]), [
    ['fixture-b', 'medium', 'succeeded'], ['fixture-b', 'medium', 'succeeded'],
  ])
  const { items, automatic } = await preview(id)
  assert.ok(automatic)
  assert.equal(automatic.version, previewVersion(items))
  assert.deepEqual(automatic.beforeRepair?.map(c => [c.slot, c.trials[0].outcome]), [['B', 'error']])
  assert.deepEqual(automatic.checks.map(c => [c.slot, c.trials[0].outcome]), [['A', 'unchanged'], ['B', 'changed']])
  assert.equal(automatic.advice?.choice, 'B')
  assert.equal(reviews.length, 1)
  const requested = JSON.parse(reviews[0].prompt.split('\n').at(-1)!)
  assert.deepEqual(requested.candidates.find((c: {slot: string}) => c.slot === 'B').trials,
    [{kind: 'button', ordinal: 1, outcome: 'changed'}])
  assert.match(reviews[0].prompt, /修复版/)
  assert.doesNotMatch(reviews[0].prompt, /throw Error|private-unchanged-text|aw-auto-/)
  const latest = items.find(item => item.slot === 'B')!
  assert.ok(!('error' in latest))
  assert.equal(latest.executionId, b.executions[1].id)
  const originalPath = '/api/tasks/' + id + '/preview/original/'
  assert.equal((await app.inject(originalPath + a.id)).statusCode, 404)
  const response = await app.inject(originalPath + b.id)
  assert.equal(response.statusCode, 200, response.body)
  const { item } = response.json<{ item: PreviewSource }>()
  assert.equal(item.candidateId, b.id)
  assert.equal(item.executionId, b.executions[0].id)
  assert.notEqual(item.snapshotHash, latest.snapshotHash)
  const snapshot = store.competitions.originalSnapshot(id, b.id)
  assert.ok(snapshot)
  assert.equal(snapshot.hash, item.snapshotHash)
  assert.equal(snapshot.files[0].content?.toString('utf8'), generatedPage('repairB', 'B', false))
  assert.ok(item.componentId && item.componentId !== latest.componentId)
  const check = await app.inject({ method: 'POST', url: '/api/preview/check',
    payload: { confirmCheck: true, componentIds: [item.componentId] } })
  assert.equal(check.statusCode, 200, check.body)
  assert.equal(check.json().checks[0].trials[0].outcome, 'error')
  assert.equal(round.review, undefined)
  assert.equal(round.acceptance, undefined)
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
})

test('两版分别变空或报错，复验仍异常时各只修一次且不发起点评', { timeout: 60_000 }, async t => {
  const { start, waitFor, preview, writes, reviews } = await fixture(t, 'stillBroken')
  const task = await waitFor(await start(true))
  assert.equal(task.automatic.stage, 'attention', task.automatic.message)
  assert.deepEqual([...writes].sort(), task.workspaces.flatMap(w => [w.path, w.path]).sort())
  const { automatic } = await preview(task.id)
  assert.ok(automatic)
  assert.deepEqual(automatic.beforeRepair?.map(c => [c.slot, c.trials[0].outcome]), [['A', 'empty'], ['B', 'error']])
  assert.deepEqual(automatic.checks.map(c => [c.slot, c.trials[0].outcome]), [['A', 'error'], ['B', 'empty']])
  assert.equal(automatic.advice, undefined)
  assert.equal(reviews.length, 0)
})

for (const [mode, stage, label] of [
  ['holdWrite', 'implementing', '双路生成'], ['holdRepair', 'repairing', '修复首帧异常'], ['holdAdvice', 'advising', '只读点评'],
] as const) {
  test('自动协作在' + label + '期间停止，取消所有在途调用', { timeout: 60_000 }, async t => {
    const { app, start, waitFor, writes, reviews, cancelled, store } = await fixture(t, mode)
    const id = await start(mode === 'holdRepair')
    const expectedWrites = mode === 'holdRepair' ? 3 : 2
    const expectedReviews = mode === 'holdAdvice' ? 1 : 0
    const task = await waitFor(id, () => writes.length === expectedWrites && reviews.length === expectedReviews)
    assert.equal(task.automatic.stage, stage, task.automatic.message)
    const response = await app.inject({ method: 'POST', url: '/api/tasks/' + id + '/automatic/cancel', payload: {} })
    assert.ok([200, 202].includes(response.statusCode), response.body)
    assert.equal((await waitFor(id)).automatic.stage, 'cancelled')
    const active = mode === 'holdAdvice' ? [reviews[0].cwd] : mode === 'holdRepair' ? [writes[2]] : [...writes]
    assert.deepEqual(cancelled.sort(), active.sort())
    assert.deepEqual([writes.length, reviews.length], [expectedWrites, expectedReviews])
    assert.equal(store.competitions.get(id)?.review, undefined)
    if (mode === 'holdRepair') {
      const b = store.competitions.get(id)!.candidates.find(c => c.slot === 'B')!
      assert.equal(writes[2], b.path)
      assert.ok(store.competitions.originalSnapshot(id, b.id))
    }
  })
}
