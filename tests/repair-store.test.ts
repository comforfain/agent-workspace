import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { snapshotHash, type CandidateSnapshot } from '../server/competition-diff.ts'
import { CompetitionStore, type Competition } from '../server/competition-store.ts'
import { TaskStore } from '../server/task-store.ts'

const base = 'a'.repeat(40)
const conflict = { statusCode: 409 }
const now = () => new Date().toISOString()

function snapshot(name: string): CandidateSnapshot {
  const content = Buffer.from('export default function Preview() { return <p>' + name + '</p> }')
  const files: CandidateSnapshot['files'] = [
    { path: 'Preview.tsx', status: 'added', mode: '100644', content, hash: createHash('sha256').update(content).digest('hex') },
    { path: 'old.css', status: 'deleted', mode: '100644', content: null, hash: null },
  ]
  return { baseCommit: base, hash: snapshotHash(base, files), files }
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('p'); CREATE TABLE sessions(id TEXT PRIMARY KEY)")
  const tasks = new TaskStore(db)
  const store = new CompetitionStore(db)
  const { id } = tasks.create('p', '比较网页', '做两版', '可交互', base, 'main')
  tasks.claim(id)
  const slots = ['A', 'B'] as const
  tasks.finish(id, slots.map(slot => ({ slot, path: resolve('virtual', id, slot), branch: id + '/' + slot })))
  const round = store.create(id, new Map(slots.map(slot => [slot, { agentId: 'codex', model: 'model-' + slot, reasoningEffort: 'low' }])))
  const originals = new Map<string, CandidateSnapshot>(slots.map(slot => [slot, snapshot(slot)]))
  for (const candidate of round.candidates) {
    const files = originals.get(candidate.slot)!.files.map(({path, status}) => ({ path, status, patch: '原版' }))
    assert.ok(store.saveExecution(round.id, { ...candidate.executions[0], status: 'succeeded', finishedAt: now(),
      nativeSessionId: randomUUID(), summary: '已生成', files, usage: { inputTokens: 3, outputTokens: 2 } }))
  }
  store.finish(round)
  const record = store.get(id)!
  const [a, b] = record.candidates
  return { db, store, id, record, a, b, originals }
}

function failedRun(record: Competition) {
  return { id: randomUUID(), finishedAt: now(), suiteHash: 'fixture',
    suite: { modulePath: 'demo.mjs', exportName: 'demo', cases: [{ name: '示例', args: [], expected: 1 }] },
    lanes: record.candidates.map(c => ({
      candidateId: c.id, slot: c.slot, executionId: c.executions.at(-1)!.id,
      passed: 0, sourceHash: null, elapsedMs: 1, results: [], error: '未提供模块',
    })) }
}

test('只重开所选方案并沿用原绑定，保留首版与另一版，修复结束后仍不能重复调用', t => {
  const { store, id, record, a, b, originals } = fixture(t)
  originals.delete('A')
  const next = store.beginRepair(record, originals)
  assert.equal(next.status, 'running')
  assert.equal(next.finishedAt, null)
  assert.deepEqual(next.candidates[0], a)
  const [first, repair] = next.candidates[1].executions
  assert.deepEqual(first, b.executions[0])
  assert.notEqual(repair.id, first.id)
  assert.deepEqual(repair, { ...first, id: repair.id, startedAt: repair.startedAt, status: 'running',
    finishedAt: null, nativeSessionId: null, files: [], summary: '', usage: null })
  assert.equal(store.originalSnapshot(id, a.id), undefined)
  assert.equal(store.originalSnapshot(randomUUID(), b.id), undefined)
  const data = store.originalSnapshot(id, b.id)!
  assert.deepEqual(data, originals.get('B'))
  data.files[0].content!.fill(0)
  assert.deepEqual(store.originalSnapshot(id, b.id), originals.get('B'))
  assert.equal(store.saveAcceptance(record.id, null, failedRun(next)), false)
  assert.throws(() => store.beginRepair(record, originals), conflict)
  assert.ok(store.saveExecution(next.id, { ...repair, finishedAt: now(), status: 'succeeded' }))
  store.finish(next)
  const done = store.get(id)!
  assert.equal(done.status, 'succeeded')
  assert.equal(done.history?.length, 0)
  assert.equal(done.lanes[1].id, repair.id)
  assert.throws(() => store.beginRepair(done, new Map([['A', snapshot('A')]])), conflict)
  assert.ok(store.saveAcceptance(done.id, null, failedRun(done)))
  assert.deepEqual(store.originalSnapshot(id, b.id), originals.get('B'))
})

test('二路修复原子保存，任何一份文件损坏都不能启动，重启后保留两份原版并中断执行', t => {
  const { db, store, id, record, a, b, originals } = fixture(t)
  originals.get('B')!.files[0].content!.fill(0)
  assert.throws(() => store.beginRepair(record, originals), conflict)
  assert.deepEqual(store.get(id), record)
  assert.equal(db.prepare('SELECT count(*) AS n FROM candidate_snapshots').get()!.n, 0)
  originals.set('B', snapshot('B'))
  const next = store.beginRepair(record, originals)
  assert.deepEqual(next.candidates.map(c => c.executions.length), [2, 2])
  const recovered = new CompetitionStore(db)
  const current = recovered.get(id)!
  assert.equal(current.status, 'interrupted')
  assert.deepEqual(current.lanes.map(l => l.status), ['interrupted', 'interrupted'])
  assert.deepEqual(recovered.originalSnapshot(id, a.id), originals.get('A'))
  assert.deepEqual(recovered.originalSnapshot(id, b.id), originals.get('B'))
  assert.throws(() => recovered.beginRepair(current, originals), conflict)
})

test('共用快照内容前同时校验传入文件和已有字节', t => {
  const { db, store, id, record, originals } = fixture(t)
  const file = originals.get('A')!.files[0]
  db.prepare('INSERT INTO snapshot_blobs VALUES (?,?)').run(file.hash, file.content)
  file.content!.fill(0)
  assert.throws(() => store.beginRepair(record, originals), conflict)
  originals.set('A', snapshot('A'))
  db.exec('UPDATE snapshot_blobs SET content=zeroblob(length(content))')
  assert.throws(() => store.beginRepair(record, originals), conflict)
  assert.deepEqual(store.get(id), record)
})

test('拒绝错误范围、过期执行、已变更的模型和基准、已验收的轮次', t => {
  const { store, record, originals, id } = fixture(t)
  assert.throws(() => store.beginRepair(record, new Map()), conflict)
  assert.throws(() => store.beginRepair(record, new Map([['C', snapshot('C')]])), conflict)
  assert.throws(() => store.beginRepair(record, new Map([['B', { ...snapshot('B'), baseCommit: 'b'.repeat(40) }]])), conflict)
  for (const field of ['id', 'agentId', 'model', 'reasoningEffort'] as const) {
    const stale = structuredClone(record)
    stale.candidates[1].executions[0][field] = 'changed'
    assert.throws(() => store.beginRepair(stale, new Map([['A', snapshot('A')]])), conflict)
  }
  assert.deepEqual(store.get(id), record)
  assert.ok(store.saveAcceptance(record.id, null, failedRun(record)))
  assert.throws(() => store.beginRepair(record, originals), conflict)
})

test('原版快照隔离首个执行、变更清单、摘要与字节，禁止挪用验收记录', t => {
  const { db, store, id, record, a, b, originals } = fixture(t)
  const next = store.beginRepair(record, new Map([['A', snapshot('A')]]))
  const read = () => store.originalSnapshot(id, a.id)
  const rejectMutation = (mutate: () => void) => {
    db.exec('SAVEPOINT fault')
    try { mutate(); assert.throws(read, conflict) }
    finally { db.exec('ROLLBACK TO fault; RELEASE fault') }
  }
  for (const sql of [
    "UPDATE candidate_snapshots SET recordedAt='bad'",
    "UPDATE candidate_snapshots SET hash='bad'",
    "UPDATE candidate_snapshots SET baseCommit='bad'",
    "UPDATE snapshot_files SET path='../test.tsx' WHERE path='Preview.tsx'",
    "UPDATE snapshot_files SET size=1 WHERE path='old.css'",
    'UPDATE snapshot_blobs SET content=zeroblob(length(content))',
  ]) rejectMutation(() => db.exec(sql))
  rejectMutation(() => db.prepare('UPDATE candidate_snapshots SET candidateId=?').run(b.id))
  rejectMutation(() => db.prepare('UPDATE candidate_snapshots SET executionId=?').run(next.candidates[0].executions[1].id))
  assert.ok(store.saveExecution(next.id, { ...next.candidates[0].executions[1], status: 'failed', finishedAt: now() }))
  store.finish(next)
  assert.ok(store.saveAcceptance(next.id, null, failedRun(next)))
  rejectMutation(() => db.prepare('UPDATE acceptance_results SET snapshotId=(SELECT id FROM candidate_snapshots) WHERE candidateId=?').run(a.id))
  assert.deepEqual(read(), originals.get('A'))
})
