import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import type { AcceptanceLane, AcceptanceRun } from '../shared/acceptance.ts'
import { Scheduler, passed, transition, workflowState, type ScheduleRequest } from '../server/scheduler.ts'

const a = path.resolve('worktrees', 'A')
const b = path.resolve('worktrees', 'B')
const job: ScheduleRequest = { taskId: 'task1', runId: 'run1', kind: 'implement', paths: [a, b], slots: 2 }
const conflict = { statusCode: 409 }

test('同目录只读对话共享路径，写入和验收要等最后一个对话释放', () => {
  const scheduler = new Scheduler(2)
  const first = scheduler.acquire({ ...job, kind: 'chat', slots: 1, paths: [a] })
  const second = scheduler.acquire({ ...job, kind: 'chat', runId: 'other', slots: 1, paths: [a] })
  first()
  assert.throws(() => scheduler.acquire({ ...job, kind: 'verify', slots: 0 }), conflict)
  assert.throws(() => scheduler.acquire({ ...job, kind: 'fusion', slots: 1 }), conflict)
  second()
  scheduler.acquire(job)()
  assert.equal(scheduler.busy, false)
})

test('多路径同步分配，最后一处冲突时不占用其余路径或执行名额', () => {
  const scheduler = new Scheduler(2)
  const release = scheduler.acquire({ ...job, taskId: 'task2', runId: 'verify', kind: 'verify', paths: [b], slots: 0 })
  assert.ok(scheduler.busy)
  assert.ok(scheduler.has('task2', 'verify'))
  assert.ok(!scheduler.has('task2', 'prepare'))
  assert.throws(() => scheduler.acquire(job), conflict)
  assert.equal(scheduler.usedSlots, 0)
  assert.ok(!scheduler.has('task1'))
  const finish = scheduler.acquire({ ...job, paths: [a] })
  assert.equal(scheduler.usedSlots, 2)
  assert.throws(() => scheduler.acquire({ ...job, kind: 'chat', paths: [], slots: 0 }), conflict)
  release()
  assert.ok(scheduler.has('task1'))
  assert.ok(!scheduler.has('task2'))
  finish()
  assert.ok(!scheduler.busy)
})

test('规范化工作区路径，父子目录双向互斥，同名前缀的相邻目录互不阻塞', () => {
  const scheduler = new Scheduler(2)
  const paths = [a, a + path.sep, b]
  const done = scheduler.acquire({ ...job, paths })
  paths.length = 0
  const other = (target: string) => scheduler.acquire({ ...job, runId: 'other', kind: 'review', slots: 0, paths: [target] })
  for (const target of [path.dirname(a), path.join(a, 'src'), b + '/./src/../', b + '/..']) {
    assert.throws(() => other(target), conflict)
  }
  const sibling = other(a + '-extra')
  sibling()
  done()
  const parent = other(path.dirname(a))
  assert.throws(() => scheduler.acquire(job), conflict)
  parent()
})

test('Windows 盘符、大小写、斜杠、长路径及 UNC 别名指向同一把锁', () => {
  const scheduler = new Scheduler(2)
  const done = scheduler.acquire({ ...job, paths: ['C:/Team/Project', '\\\\Host\\Share\\Repo'] })
  for (const target of ['c:\\team\\PROJECT\\', 'C:/TEAM/other/../project/src', '\\\\?\\C:\\Team\\Project',
    '\\\\host\\share\\repo', '\\\\?\\UNC\\HOST\\share\\REPO\\src']) {
    assert.throws(() => scheduler.acquire({ ...job, runId: 'other', slots: 0, paths: [target] }), conflict, target)
  }
  done()
})

test('空路径会话只占名额，复用执行标识时旧释放函数无效，关闭后仍可释放', () => {
  const scheduler = new Scheduler(2)
  const chat = { ...job, kind: 'chat' as const, paths: [], slots: 1 }
  const first = scheduler.acquire(chat)
  assert.throws(() => scheduler.acquire({ ...job, runId: 'too-large' }), conflict)
  const second = scheduler.acquire({ ...job, runId: 'second', kind: 'fusion', slots: 1 })
  assert.ok(scheduler.has(job.taskId, 'fusion'))
  assert.throws(() => scheduler.acquire({ ...chat, runId: 'third' }), conflict)
  first()
  const next = scheduler.acquire(chat)
  first()
  assert.equal(scheduler.usedSlots, 2)
  scheduler.close()
  scheduler.close()
  assert.throws(() => scheduler.acquire({ ...job, runId: 'review', paths: [], slots: 0 }), conflict)
  second()
  next()
  next()
  assert.equal(scheduler.usedSlots, 0)
  assert.ok(!scheduler.busy)
  assert.throws(() => scheduler.acquire(chat), conflict)
})

test('非法名额和缺失标识不能破坏容量或遗留锁', () => {
  assert.throws(() => new Scheduler(0), RangeError)
  const scheduler = new Scheduler(2)
  for (const invalid of [{ slots: -1 }, { slots: 0.5 }, { slots: NaN }, { taskId: '' }, { runId: ' ' }, { paths: [''] }]) {
    assert.throws(() => scheduler.acquire({ ...job, ...invalid }), { statusCode: 400 })
  }
  assert.equal(scheduler.usedSlots, 0)
  assert.ok(!scheduler.busy)
})

test('执行状态允许正常结束、自动验收和中断，拒绝取消后成功及终态回退', () => {
  assert.equal(transition('running', 'succeeded'), 'succeeded')
  assert.equal(transition(transition('running', 'verifying'), 'failed'), 'failed')
  assert.equal(transition(transition('running', 'cancelling'), 'cancelled'), 'cancelled')
  for (const from of ['running', 'cancelling', 'verifying'] as const) {
    assert.equal(transition(from, 'interrupted'), 'interrupted')
  }
  for (const from of ['succeeded', 'failed', 'cancelled', 'interrupted'] as const) {
    assert.throws(() => transition(from, 'running'), conflict)
  }
  assert.throws(() => transition('cancelling', 'succeeded'), conflict)
  assert.throws(() => transition('verifying', 'running'), conflict)
})

const task = { status: 'ready' as const }
const lane: AcceptanceLane = {
  slot: 'A', sourceHash: 'source', elapsedMs: 3, passed: 1, results: [{ status: 'passed' }],
  snapshot: { id: 'snapshot', hash: 'hash', baseCommit: 'base', files: [
    { path: 'demo.js', status: 'added', mode: '100644', hash: 'source', size: 10 },
  ] },
}
const acceptance: AcceptanceRun = {
  id: 'run', finishedAt: '2026-01-01T00:00:00Z', suiteHash: 'suite',
  suite: { modulePath: 'demo.js', exportName: 'demo', cases: [{ name: '示例', args: [1], expected: 1 }] },
  lanes: [lane, { ...lane, slot: 'B', passed: 0, results: [{ status: 'failed' }] }],
}
const checked = { status: 'succeeded' as const, acceptance }
const state = (competition: NonNullable<Parameters<typeof workflowState>[0]['competition']>, verifying = false) =>
  workflowState({ task, competition, verifying })

test('工作区准备、执行和验收彼此独立，模型完成不代表验收通过', () => {
  for (const status of ['awaiting_approval', 'preparing', 'blocked', 'interrupted', 'ready'] as const) {
    assert.equal(workflowState({ task: { status }, competition: null }), status)
  }
  assert.equal(state({ status: 'running' }), 'implementing')
  assert.equal(state({ status: 'partial' }), 'failed')
  for (const status of ['cancelled', 'failed', 'interrupted', 'cancelling'] as const) assert.equal(state({ status }), status)
  assert.equal(state({ status: 'succeeded' }), 'awaiting_verification')
  assert.equal(state(checked, true), 'verifying')
  assert.equal(state({ ...checked, acceptance: { ...acceptance, legacy: true } }), 'awaiting_verification')
  assert.equal(state({ ...checked, acceptance: { ...acceptance, lanes: [acceptance.lanes[1]] } }), 'verification_failed')
})

test('验收需要快照、完整用例和一致的通过数，A/B 可直接审查且只认本轮选择', () => {
  assert.ok(passed(lane, 1))
  assert.ok(!passed({ ...lane, passed: 0, results: [] }, 0))
  assert.ok(!passed(lane, 2))
  assert.ok(!passed({ ...lane, error: '读取失败' }, 1))
  assert.ok(!passed({ ...lane, passed: 0 }, 1))
  assert.ok(!passed({ ...lane, snapshot: undefined }, 1))
  assert.ok(!passed({ ...lane, results: [{ status: 'failed' }] }, 1))
  assert.equal(state(checked), 'awaiting_review')
  const review = { runId: acceptance.id, choice: 'A' }
  assert.equal(state({ ...checked, review }), 'selected')
  assert.equal(state({ ...checked, review: { ...review, choice: 'defer' } }), 'deferred')
  assert.equal(state({ ...checked, review: { ...review, choice: 'B' } }), 'awaiting_review')
  assert.equal(state({ ...checked, review: { ...review, runId: 'old' } }), 'awaiting_review')
})

test('融合不能沿用旧两路验收，中断后以重新验收的产物为准', () => {
  const fusion = { baseRunId: acceptance.id, status: 'interrupted' as const }
  assert.equal(state({ ...checked, fusion: { ...fusion, status: 'running' } }), 'fusing')
  assert.equal(state({ ...checked, fusion: { ...fusion, status: 'verifying' } }), 'verifying')
  assert.equal(state({ ...checked, fusion: { ...fusion, status: 'succeeded' } }), 'awaiting_verification')
  assert.equal(state({ ...checked, fusion }), 'interrupted')
  const rerun = { ...acceptance, id: 'new', lanes: [...acceptance.lanes, { ...lane, slot: 'C' }] }
  assert.equal(state({ ...checked, fusion, acceptance: rerun, review: { choice: 'C', runId: rerun.id } }), 'selected')
})
