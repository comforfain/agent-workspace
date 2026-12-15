import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CandidateStore } from '../server/candidate-store.ts'
import { CompetitionStore } from '../server/competition-store.ts'
import type { CapturedRun } from '../server/acceptance.ts'

const now = '2026-12-12T00:00:00.000Z'
const suite = { modulePath: 'demo.js', exportName: 'demo', cases: [{ name: 'one', args: [], expected: 1 }] }
const result = { sourceHash: 'prior', elapsedMs: 1, passed: 1, results: [{ status: 'passed' as const, actual: '1' }] }

function oldFixture(db: DatabaseSync, missing = false) {
  db.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY);
    INSERT INTO tasks VALUES ('task');
    CREATE TABLE task_workspaces(taskId TEXT,slot TEXT,path TEXT,branch TEXT);
    INSERT INTO task_workspaces VALUES ('task','A','path-a','branch-a');
    CREATE TABLE task_competitions(id TEXT PRIMARY KEY, taskId TEXT, model TEXT, reasoningEffort TEXT,
      handoffRevision INTEGER,status TEXT,startedAt TEXT,finishedAt TEXT,laneA TEXT,laneB TEXT);
  `)
  if (!missing) db.exec("INSERT INTO task_workspaces VALUES ('task','B','path-b','branch-b')")
  const lane = { status: 'succeeded', startedAt: now, finishedAt: now, nativeSessionId: 'original', summary: '原有摘要',
    error: null, files: [], commands: [], usage: null }
  const acceptance = { id: 'verification', suite, suiteHash: 'suite-hash', finishedAt: now,
    lanes: ['A','B','C'].map(slot => ({ slot, ...result })) }
  const fusion = { ...lane, id: 'exec-c', path: 'path-c', branch: 'branch-c', slot: 'C', model: null, reasoningEffort: null,
    keepA: '甲', keepB: '乙', baseRunId: 'before-c', suiteHash: 'suite-hash', sourceHashes: { A: 'a', B: 'b' },
    review: { id: 'opinion', choice: 'B', reviewedAt: now, runId: 'verification' } }
  db.prepare("INSERT INTO task_competitions VALUES ('round','task','example',NULL,2,'succeeded',?,?,?,?)").run(now, now,
    JSON.stringify({ ...lane, slot: 'A', acceptance, fusion }), JSON.stringify({ ...lane, slot: 'B' }))
}

test('升级只导入一次，保留旧轮成绩和意见，缺少历史字节的结果不能当作有效审批', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  oldFixture(db)
  const before = db.prepare('SELECT * FROM task_competitions').get()
  const store = new CompetitionStore(db)
  const record = store.get('task')!
  assert.equal(record.workflow, 'awaiting_verification')
  assert.equal(record.target, undefined)
  assert.equal(record.review, undefined)
  assert.equal(record.fusion?.keepB, '乙')
  assert.equal(record.fusion?.id, 'exec-c')
  assert.deepEqual(record.candidates.map(c => [c.slot, c.executions[0].summary]), [['A','原有摘要'],['B','原有摘要'],['C','原有摘要']])
  const { run, review } = store.historyItem(record.id, 'verification')
  assert.equal(run.legacy, true)
  assert.equal(run.lanes.length, 3)
  assert.ok(run.lanes.every(l => l.passed === 1 && !l.snapshot))
  assert.equal(review?.choice, 'B')
  assert.equal(store.review(record.id, review!.id, { ...review!, id: 'other' }), false)
  assert.deepEqual(new CompetitionStore(db).get('task'), record)
  assert.deepEqual(db.prepare('SELECT * FROM task_competitions').get(), before)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
})

test('迁移遇到缺失的旧工作区时整个事务回滚，修复后可以重试', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  oldFixture(db, true)
  const before = db.prepare('SELECT * FROM task_competitions').get()
  assert.throws(() => new CompetitionStore(db), /缺少工作区/)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='arena_rounds'").get(), undefined)
  assert.deepEqual(db.prepare('SELECT * FROM task_competitions').get(), before)
  db.exec("INSERT INTO task_workspaces VALUES ('task','B','path-b','branch-b')")
  assert.equal(new CompetitionStore(db).get('task')?.history?.length, 1)
})

test('自定义候选支持多次执行、版本去重和跨执行防串写，错误绑定时整轮回滚', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY); INSERT INTO tasks VALUES ('task')")
  const store = new CompetitionStore(db)
  const candidates = new CandidateStore(db)
  const round = store.create('task', undefined, null, ['left', 'right', 'third'].map(slot => ({ slot, path: slot, branch: slot })))
  const first = round.candidates[0]
  assert.throws(() => candidates.beginExecution(first.id, { ...first.executions[0], id: 'repeat' }), /UNIQUE/)
  for (const candidate of round.candidates) {
    const execution = candidate.executions[0]
    assert.ok(store.saveExecution(round.id, { ...execution, finishedAt: now, status: 'succeeded' }))
    assert.equal(store.saveExecution(round.id, execution), false)
  }
  candidates.beginExecution(first.id, { ...first.executions[0], id: 'repeat' })
  assert.throws(() => store.finish(round), /尚未全部结束/)
  assert.ok(store.saveExecution(round.id, { ...first.executions[0], id: 'repeat', finishedAt: now, status: 'succeeded' }))
  store.finish(round)
  const latest = store.get('task')!
  assert.deepEqual(latest.candidates.map(c => c.executions.length), [2,1,1])
  const content = Buffer.from('export const demo = () => 1')
  const hash = createHash('sha256').update(content).digest('hex')
  const file = { path: 'demo.js', mode: '100644' as const, status: 'added' as const, hash }
  const snapshots: CapturedRun['snapshots'] = new Map()
  const lanes = latest.candidates.map(c => {
    const snapshot = { id: 'file-' + c.slot, hash: 'version', baseCommit: 'base', files: [{ ...file, size: content.length }] }
    snapshots.set(snapshot.id, { hash: snapshot.hash, baseCommit: snapshot.baseCommit, files: [{ ...file, content }] })
    return { ...result, sourceHash: hash, snapshot, candidateId: c.id, executionId: c.executions.at(-1)!.id, slot: c.slot }
  })
  const run = { id: 'check', suiteHash: 'suite-hash', suite, finishedAt: now, lanes }
  assert.throws(() => store.saveAcceptance(round.id, null, { ...run, lanes: [] }), /未覆盖/)
  const invalid = lanes.map((lane, i) => i === 2 ? { ...lane, executionId: first.executions[0].id } : lane)
  assert.throws(() => store.saveAcceptance(round.id, null, { ...run, lanes: invalid }, snapshots), /不匹配/)
  assert.equal(store.get('task')!.history?.length, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM snapshot_blobs').get()?.n, 0)
  assert.ok(store.saveAcceptance(round.id, null, run, snapshots))
  const blobs = db.prepare('SELECT content FROM snapshot_blobs').all()
  assert.equal(blobs.length, 1)
  assert.deepEqual(Buffer.from(blobs[0].content as Uint8Array), content)
  assert.deepEqual(store.historyItem(round.id, run.id).run, run)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
