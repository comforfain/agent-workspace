import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { snapshotHash, type CandidateSnapshot } from '../server/competition-diff.ts'
import { CompetitionStore } from '../server/competition-store.ts'
import { CandidateStore } from '../server/candidate-store.ts'
import { TaskStore } from '../server/task-store.ts'
import type { AcceptanceRun } from '../shared/acceptance.ts'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const base = 'a'.repeat(40)
const now = new Date().toISOString()
const suite = { modulePath: 'src/demo.mjs', exportName: 'demo', cases: [{ name: 'one', args: [], expected: 1 }] }
const conflict = { statusCode: 409 }

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('p'); CREATE TABLE sessions(id TEXT PRIMARY KEY)")
  const tasks = new TaskStore(db)
  const store = new CompetitionStore(db)
  function approved(binaryPath = 'asset.bin') {
    const { id } = tasks.create('p', '测试', '实现函数', '通过用例', base, 'main')
    tasks.claim(id)
    tasks.finish(id, (['A', 'B'] as const).map(slot => ({ slot, path: path.resolve('virtual', id, slot), branch: id + '/' + slot })))
    const round = store.create(id)
    const [a, b] = round.candidates
    for (const candidate of round.candidates) {
      assert.ok(store.saveExecution(round.id, { ...candidate.executions[0], finishedAt: now, status: 'succeeded' }))
    }
    store.finish(round)
    const source = Buffer.from('\ufeffexport const demo = () => 1\r\n')
    const binary = Buffer.from([0, 255, 1, 2])
    const files: CandidateSnapshot['files'] = [
      { path: binaryPath, status: 'added', mode: '100644', hash: hash(binary), content: binary },
      { path: 'old.txt', status: 'deleted', mode: '100644', hash: null, content: null },
      { path: suite.modulePath, status: 'modified', mode: '100755', hash: hash(source), content: source },
    ]
    const snapshot = { hash: snapshotHash(base, files), baseCommit: base, files }
    const manifest = { id: randomUUID(), hash: snapshot.hash, baseCommit: base,
      files: files.map(({ content, ...item }) => ({ ...item, size: content?.length ?? 0 })) }
    const run: AcceptanceRun = { id: randomUUID(), suite, suiteHash: hash(JSON.stringify(suite)), finishedAt: now, lanes: [
      { candidateId: a.id, executionId: a.executions[0].id, slot: 'A', snapshot: manifest, elapsedMs: 1,
        passed: 1, sourceHash: hash(source), results: [{ status: 'passed' }] },
      { candidateId: b.id, executionId: b.executions[0].id, slot: 'B', elapsedMs: 1,
        passed: 0, sourceHash: null, results: [], error: '缺少模块' },
    ] }
    assert.ok(store.saveAcceptance(round.id, null, run, new Map([[manifest.id, snapshot]])))
    const review = { id: randomUUID(), runId: run.id, candidateId: a.id, choice: 'A', reviewedAt: now,
      snapshotId: manifest.id, snapshotHash: snapshot.hash, targetBranch: 'main', targetHead: base }
    assert.ok(store.review(round.id, null, review))
    return { id, round, a, b, run, review, snapshot, read: () => store.reviewedSnapshot(id, review.id) }
  }
  return { db, store, approved }
}

test('合并读取已审批的完整二进制、删除和模块字节，隔离任务及旧审批', t => {
  const { store, approved } = fixture(t)
  const one = approved()
  const two = approved()
  const data = one.read()
  assert.deepEqual(data, one.snapshot)
  assert.ok(Buffer.isBuffer(data.files[0].content))
  data.files[0].content![0] = 42
  assert.deepEqual(one.read(), one.snapshot)
  assert.throws(() => store.reviewedSnapshot(two.id, one.review.id), conflict)
  const deferred = { ...one.review, id: randomUUID(), choice: 'defer', candidateId: null, snapshotId: null, snapshotHash: null }
  assert.ok(store.review(one.round.id, one.review.id, deferred))
  assert.throws(one.read, conflict)
  assert.throws(() => store.reviewedSnapshot(one.id, deferred.id), conflict)
  assert.deepEqual(two.read(), two.snapshot)
  const latest = { ...two.run, id: randomUUID(), lanes: two.run.lanes.map(l => ({ ...l, snapshot: undefined, error: '未通过' })) }
  assert.ok(store.saveAcceptance(two.round.id, two.run.id, latest))
  assert.throws(two.read, conflict)
})

test('验收、目标、执行、文件和字节的任一证据失效均阻止合并', t => {
  const { db, approved } = fixture(t)
  const { a, b, snapshot, read } = approved()
  const rejectMutation = (change: () => void) => {
    db.exec('SAVEPOINT fault')
    try { change(); assert.throws(read, conflict) }
    finally { db.exec('ROLLBACK TO fault; RELEASE fault') }
  }
  for (const sql of [
    "UPDATE tasks SET baseCommit='bad'",
    "UPDATE task_targets SET branch='other'",
    "UPDATE candidate_reviews SET snapshotHash='bad'",
    "UPDATE candidate_reviews SET targetHead='bad'",
    'UPDATE acceptance_runs SET legacy=1',
    "UPDATE acceptance_runs SET suite=json_set(suite,'$.cases[0].expected',2)",
    "UPDATE acceptance_results SET result=json_set(result,'$.results[0].status','failed')",
    "UPDATE acceptance_results SET result=json_set(result,'$.sourceHash','bad')",
    "UPDATE candidate_snapshots SET baseCommit='bad'",
    "UPDATE snapshot_files SET mode='120000' WHERE path='asset.bin'",
    "UPDATE snapshot_files SET status='unexpected' WHERE path='asset.bin'",
    "UPDATE snapshot_files SET size=size+1 WHERE path='old.txt'",
    "UPDATE snapshot_files SET size=size+1 WHERE path='asset.bin'",
    "DELETE FROM snapshot_files WHERE path='old.txt'",
    "UPDATE snapshot_blobs SET content=x'00ff0103' WHERE length(content)=4",
  ]) rejectMutation(() => db.exec(sql))
  rejectMutation(() => db.prepare('UPDATE candidate_snapshots SET candidateId=?').run(b.id))
  rejectMutation(() => db.prepare('UPDATE candidate_snapshots SET executionId=?').run(b.executions[0].id))
  rejectMutation(() => new CandidateStore(db).beginExecution(a.id, {
    ...a.executions[0], id: randomUUID(), status: 'succeeded', finishedAt: now,
  }))
  assert.deepEqual(read(), snapshot)
})

test('即使摘要匹配也拒绝越界路径、保留名、路径别名和目录冲突', t => {
  const { approved } = fixture(t)
  for (const name of ['../evil', '/root', 'C:/x', 'a\\b', '.Git/config', 'GIT~1/config', 'a//b', 'aux.js', 'a.', 'OLD.TXT', 'src']) {
    assert.throws(approved(name).read, conflict, name)
  }
})
