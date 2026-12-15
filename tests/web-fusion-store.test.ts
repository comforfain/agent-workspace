import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { snapshotHash, type CandidateSnapshot } from '../server/competition-diff.ts'
import { CompetitionStore, type Fusion } from '../server/competition-store.ts'
import { inspectionVersion } from '../shared/preview.ts'

const base = 'a'.repeat(40)
const files = [{ path: 'Preview.tsx', status: 'added' as const, patch: '仅用于展示' }]

function snapshot(slot: string): CandidateSnapshot {
  const content = Buffer.from('export default () => <p>' + slot + '</p>')
  const entries: CandidateSnapshot['files'] = [{ path: 'Preview.tsx', status: 'added', mode: '100644',
    content, hash: createHash('sha256').update(content).digest('hex') }]
  return { baseCommit: base, hash: snapshotHash(base, entries), files: entries }
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, status TEXT, baseCommit TEXT)')
  db.prepare('INSERT INTO tasks VALUES (?,?,?)').run('task', 'ready', base)
  const store = new CompetitionStore(db)
  store.checkTarget('task', base, { branch: 'main', head: base })
  const round = store.create('task', undefined, null, ['A', 'B'].map(slot => ({ slot, path: slot, branch: slot })))
  const now = new Date().toISOString()
  for (const lane of round.lanes) {
    assert.ok(store.saveExecution(round.id, { ...lane, files, status: 'succeeded', finishedAt: now }))
  }
  store.finish(round)
  const snapshots = new Map(round.candidates.map(c => [c.id, snapshot(c.slot)]))
  const fusion: Fusion = { ...round.lanes[0], id: randomUUID(), path: 'C', branch: 'C', slot: 'C',
    kind: 'web', keepA: '布局', keepB: '交互', notes: '保留中文提示', baseRunId: null, suiteHash: null,
    sourceHashes: { A: snapshot('A').hash, B: snapshot('B').hash }, status: 'running',
    model: null, reasoningEffort: null, startedAt: now, finishedAt: null }
  const count = () => db.prepare('SELECT count(*) AS n FROM candidate_snapshots').get()!.n
  return { db, store, id: round.id, fusion, snapshots, count }
}

test('网页融合要求完整的 A/B 快照，来源错配或损坏时事务不写入 C', t => {
  const { db, store, id, fusion, snapshots, count } = fixture(t)
  const [a, b] = [...snapshots.keys()]
  assert.equal(store.beginFusion(id, fusion), false)
  assert.equal(store.beginFusion(id, fusion, new Map([[a, snapshot('A')], [b, snapshot('A')]])), false)
  snapshots.get(b)!.files[0].content!.fill(0)
  assert.throws(() => store.beginFusion(id, fusion, snapshots), { statusCode: 409 })
  assert.equal(count(), 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM snapshot_blobs').get()!.n, 0)
  assert.equal(store.get('task')!.fusion, undefined)
})

test('网页融合在复验中断后保留来源与补充要求，拒绝迟到的检查结果', t => {
  const { db, store, id, fusion, snapshots, count } = fixture(t)
  assert.ok(store.beginFusion(id, fusion, snapshots))
  assert.equal(store.beginFusion(id, fusion, snapshots), false)
  assert.equal(count(), 2)
  fusion.status = 'verifying'
  assert.ok(store.saveFusion(id, fusion))
  const recovered = new CompetitionStore(db).get('task')!
  assert.equal(recovered.workflow, 'interrupted')
  assert.equal(recovered.fusion?.kind, 'web')
  assert.equal(recovered.fusion.notes, fusion.notes)
  assert.deepEqual(recovered.fusion.sourceHashes, fusion.sourceHashes)
  assert.equal(store.saveFusion(id, fusion), false)
  assert.equal(count(), 2)
})

test('网页 C 的三路检查绑定实际版本，完整落盘后仍不能写入可合并的 JS 验收记录', t => {
  const { db, store, id, fusion, snapshots, count } = fixture(t)
  assert.ok(store.beginFusion(id, fusion, snapshots))
  fusion.status = 'verifying'
  assert.ok(store.saveFusion(id, fusion))
  const { candidates } = store.get('task')!
  const output = snapshot('C')
  fusion.status = 'succeeded'
  fusion.finishedAt = new Date().toISOString()
  fusion.files = files
  fusion.checks = candidates.map(c => ({ slot: c.slot, ok: true, detail: '首屏有内容', trials: [] }))
  fusion.version = inspectionVersion(candidates.map(c => ({
    candidateId: c.id, executionId: c.executions[0].id, snapshotHash: snapshot(c.slot).hash,
  })))
  assert.equal(store.saveFusion(id, fusion), false)
  assert.equal(store.saveFusion(id, fusion, snapshot('旧版')), false)
  fusion.checks[2].trials.push({ kind: 'button', ordinal: 1, outcome: 'empty' })
  assert.equal(store.saveFusion(id, fusion, output), false)
  fusion.checks[2].trials = []
  assert.equal(count(), 2)
  assert.ok(store.saveFusion(id, fusion, output))
  assert.equal(count(), 3)
  const reopened = new CompetitionStore(db)
  const view = reopened.get('task')!
  assert.equal(view.workflow, 'web_checked')
  assert.equal(view.fusion?.version, fusion.version)
  assert.deepEqual(view.fusion?.checks, fusion.checks)
  assert.equal(view.acceptance, undefined)
  assert.equal(reopened.saveAcceptance(id, null, { id: randomUUID(), finishedAt: fusion.finishedAt,
    suite: { modulePath: 'sample.mjs', exportName: 'sample', cases: [] }, suiteHash: 'unused', lanes: [] }), false)
})
