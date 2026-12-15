import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { inspectionVersion } from '../shared/preview.ts'
import type { Recommendation } from '../shared/visual.ts'
import type { WebIteration } from '../shared/web-versions.ts'
import { snapshotHash, type CandidateSnapshot } from '../server/competition-diff.ts'
import { CompetitionStore, type Fusion } from '../server/competition-store.ts'
import { layoutReport } from '../server/layout-analysis.ts'
import { WebVersionStore } from '../server/web-version-store.ts'

const base = 'f'.repeat(40)
const now = new Date().toISOString()
const conflict = {statusCode: 409}
const files = [{path: 'Preview.tsx', status: 'added' as const, patch: ''}]

function page(label: string): CandidateSnapshot {
  const content = Buffer.from('export default () => <p>' + label + '</p>')
  const entries: CandidateSnapshot['files'] = [{path: 'Preview.tsx', status: 'added', mode: '100644',
    content, hash: createHash('sha256').update(content).digest('hex')}]
  return {baseCommit: base, files: entries, hash: snapshotHash(base, entries)}
}

function completed(db: DatabaseSync) {
  const task = randomUUID()
  db.prepare('INSERT INTO tasks VALUES (?,?,?)').run(task, 'ready', base)
  const competitions = new CompetitionStore(db)
  competitions.checkTarget(task, base, {branch: 'main', head: base})
  const round = competitions.create(task, undefined, null, ['A', 'B'].map(slot => ({slot, path: slot, branch: slot})))
  for (const lane of round.lanes) {
    assert.ok(competitions.saveExecution(round.id, {...lane, files, status: 'succeeded', finishedAt: now}))
  }
  competitions.finish(round)
  const snapshots = new Map(round.candidates.map(c => [c.id, page(c.slot)]))
  const fusion: Fusion = {...round.lanes[0], id: randomUUID(), slot: 'C', kind: 'web', path: 'C', branch: 'C',
    sourceHashes: {A: page('A').hash, B: page('B').hash}, keepA: '布局', keepB: '反馈', baseRunId: null, suiteHash: null,
    status: 'running', model: null, reasoningEffort: null, startedAt: now, finishedAt: null}
  assert.ok(competitions.beginFusion(round.id, fusion, snapshots))
  const {candidates} = competitions.get(task)!
  const version = inspectionVersion(candidates.map(c => ({
    candidateId: c.id, executionId: c.executions[0].id, snapshotHash: page(c.slot).hash,
  })))!
  assert.ok(competitions.saveFusion(round.id, {...fusion, status: 'verifying'}))
  assert.ok(competitions.saveFusion(round.id, {...fusion, status: 'succeeded', finishedAt: now, files, version,
    checks: candidates.map(c => ({slot: c.slot, ok: true, detail: '有内容', trials: []}))}, page('C')))
  return {id: round.id, version, candidates}
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, status TEXT, baseCommit TEXT)')
  const round = completed(db)
  const store = new WebVersionStore(db)
  const before = db.prepare('SELECT COUNT(*) n FROM candidate_snapshots').get()!.n
  t.after(() => {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM candidate_snapshots').get()!.n, before)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM acceptance_runs').get()!.n, 0)
  })
  t.after(() => db.close())
  return {db, store, ...round}
}

function iteration(baseId = 'C', number = 1): WebIteration {
  const id = randomUUID()
  return {id, baseId, number, path: id, status: 'running', request: '调整标题', model: 'fixture', reasoningEffort: 'low',
    error: null, startedAt: now, finishedAt: null}
}

function finish(item: WebIteration): WebIteration {
  return {...item, status: 'succeeded', finishedAt: now, check: {slot: '优化 ' + item.number, ok: true, detail: '可试用', trials: []}}
}

function proposal(t: TestContext) {
  const context = fixture(t)
  const {store, id, version} = context
  const clean = {headings: 1, controls: 1, textLength: 15, issues: []}
  const screens = {desktop: clean}
  const report: Recommendation = {model: 'fixture', size: 'layout', layouts: {A: screens, B: screens, C: screens},
    reason: '清楚', caution: '核对标题', choice: 'B', runId: version,
    comparison: ['A', 'B', 'C'].map(slot => ({slot, visual: '布局', code: '可点击'}))}
  const before = {desktop: {...clean, issues: [{kind: 'orphan' as const, count: 1}]}}
  const first = iteration('B')
  return {...context, report, first, before, screens, start: () => {
    report.layouts!.B = before
    store.saveRecommendation(id, version, report)
    store.begin(id, version, 0, first, true)
    store.update(id, version, {...first, status: 'verifying'})
  }}
}

test('历史双尺寸建议仍可读取，只有手机问题时不能自动启动电脑优化', t => {
  const {store, id, version, report, first, before, screens} = proposal(t)
  const legacy = {...screens, phone: before.desktop}
  report.layouts!.B = legacy
  store.saveRecommendation(id, version, report)
  assert.deepEqual(store.recommendation(id, version), report)
  assert.throws(() => store.begin(id, version, 0, first, true), conflict)
  assert.equal(store.get(id, version).revision, 0)
})

test('三版推荐只能从有提示的胜出版本起步，重启后仍等待选择，不能冒充采纳或追加一轮', t => {
  const {db, store, id, version, report, first, before} = proposal(t)
  store.saveRecommendation(id, version, report)
  assert.throws(() => store.begin(id, version, 0, first, true), conflict)
  report.layouts!.B = before
  store.saveRecommendation(id, version, report)
  assert.throws(() => store.begin(id, version, 0, iteration('A'), true), conflict)
  assert.throws(() => store.begin(id, version, 0, {...first, request: ''}, true), conflict)
  assert.equal(store.get(id, version).revision, 0)
  store.begin(id, version, 0, first, true)
  store.update(id, version, {...first, status: 'verifying'})
  store.update(id, version, finish(first), page('optimized'))
  const reopened = new WebVersionStore(db)
  const pending = reopened.get(id, version)
  assert.equal(pending.adopted, undefined)
  assert.equal(pending.proposed, 'B')
  assert.equal(pending.iterations[0].baseId, 'B')
  assert.throws(() => reopened.begin(id, version, pending.revision, iteration('B', 2)), conflict)
  assert.throws(() => reopened.begin(id, version, pending.revision, iteration('B', 2), true), conflict)
  assert.throws(() => reopened.adopt(id, version, pending.revision, 'proposal:B'), conflict)
  const selected = reopened.adopt(id, version, pending.revision, first.id)
  assert.equal(selected.adopted, first.id)
  assert.equal(selected.proposed, undefined)
  assert.equal(selected.iterations[0].baseId, 'B')
  assert.equal(reopened.begin(id, version, selected.revision, iteration(first.id, 2)).iterations.length, 2)
})

test('待采纳版本可重测前后排版，原始报告、交互和版本号不变，重启后展示最新结果', t => {
  const {db, store, id, version, first, before, screens, start} = proposal(t)
  start()
  const output = finish(first)
  output.check!.trials.push({kind: 'button', ordinal: 1, outcome: 'changed'})
  const original = layoutReport(before, {desktop: {...screens.desktop, issues: [{kind: 'clipped', count: 3}]}})
  const next = layoutReport(before, screens)
  store.update(id, version, {...output, layout: original}, page('optimized'))
  const previous = store.get(id, version)
  store.saveProposalLayout(id, version, previous.revision, first.id, next)
  const reopened = new WebVersionStore(db)
  assert.deepEqual(reopened.get(id, version), {...previous, iterations: [{...output, layout: next}]})
  const raw = () => JSON.parse(String(db.prepare('SELECT report FROM web_iterations WHERE id=?').get(first.id)!.report))
  assert.deepEqual(raw(), {...output.check, layout: original, recheckedLayout: next})
  const newer = layoutReport(screens, screens)
  reopened.saveProposalLayout(id, version, previous.revision, first.id, newer)
  assert.deepEqual(raw(), {...output.check, layout: original, recheckedLayout: newer})
  assert.equal(reopened.adopt(id, version, previous.revision, first.id).adopted, first.id)
  assert.throws(() => reopened.saveProposalLayout(id, version, previous.revision + 1, first.id, next), conflict)
})

test('本机复查不沿用首次排版错误，拒绝凭据、单版报告、旧版本与失效的检查或快照', t => {
  const {db, store, id, version, first, before, screens, start} = proposal(t)
  start()
  const report = layoutReport(before, screens)
  const save = () => store.saveProposalLayout(id, version, 2, first.id, report)
  assert.throws(save, conflict)
  const output = finish(first)
  const original = {...output, layoutError: '首次检查失败'}
  store.update(id, version, original, page('optimized'))
  assert.throws(() => store.saveProposalLayout(id, version, 2, first.id, {...report, fingerprint: randomUUID()}), conflict)
  assert.throws(() => store.saveProposalLayout(id, version, 2, first.id, layoutReport(before)), conflict)
  assert.throws(() => store.saveProposalLayout(id, version, 2, randomUUID(), report), conflict)
  assert.throws(() => store.saveProposalLayout(id, version, 1, first.id, report), conflict)
  assert.throws(() => store.saveProposalLayout(id, 'stale', 2, first.id, report), conflict)
  assert.deepEqual(store.get(id, version).iterations, [original])
  save()
  assert.deepEqual(store.get(id, version).iterations, [{...output, layout: report}])
  const raw = db.prepare('SELECT report FROM web_iterations WHERE id=?').get(first.id)!.report
  assert.deepEqual(JSON.parse(String(raw)), {...output.check, layoutError: original.layoutError, recheckedLayout: report})
  for (const change of [
    () => db.prepare("UPDATE web_adoptions SET hash='other' WHERE roundId=?").run(id),
    () => db.prepare("UPDATE web_iterations SET report=json_set(report,'$.ok',0) WHERE id=?").run(first.id),
    ...['B', 'optimized'].map(name => () => db.prepare('UPDATE snapshot_blobs SET content=zeroblob(length(content)) WHERE hash=?')
      .run(page(name).files[0].hash)),
  ]) {
    db.exec('SAVEPOINT damaged')
    try {
      change()
      assert.throws(save, conflict)
    } finally { db.exec('ROLLBACK TO damaged; RELEASE damaged') }
  }
})

test('仅采纳冻结版本，连续优化可选回原方案，重启后快照和推荐不丢失', t => {
  const {db, store, id, version} = fixture(t)
  const report: Recommendation = {model: 'fixture', size: 'phone', reason: '清楚', caution: '核对标题', choice: 'C',
    runId: version, comparison: ['A', 'B', 'C'].map(slot => ({slot, visual: '布局', code: '可点击'}))}
  assert.throws(() => store.saveRecommendation(id, version, {...report, runId: 'stale'}), conflict)
  store.saveRecommendation(id, version, report)
  const changes = () => db.prepare('SELECT total_changes() n').get()!.n
  const count = changes()
  store.saveRecommendation(id, version, report)
  assert.deepEqual(store.get(id, version), {revision: 0, iterations: []})
  assert.equal(changes(), count)
  assert.equal(store.recommendation(id, 'old'), undefined)
  for (const slot of ['A', 'B', 'C']) assert.deepEqual(store.snapshot(id, version, slot), page(slot))
  assert.throws(() => store.begin(id, version, 0, iteration()), conflict)
  assert.equal(store.adopt(id, version, 0, 'C').revision, 1)
  assert.deepEqual(store.adoptedSnapshot(id, version, 1, 'C'), page('C'))
  assert.throws(() => store.adoptedSnapshot(id, version, 1, 'A'), conflict)
  assert.throws(() => store.adoptedSnapshot(id, version, 0, 'C'), conflict)
  assert.throws(() => store.adopt(id, version, 0, 'B'), conflict)
  assert.throws(() => store.begin(id, version, 1, iteration('B')), conflict)
  const first = iteration()
  assert.deepEqual(store.begin(id, version, 1, first), {revision: 2, adopted: 'C', iterations: [first]})
  assert.throws(() => store.begin(id, version, 2, iteration('C', 2)), conflict)
  assert.throws(() => store.adopt(id, version, 2, 'A'), conflict)
  assert.throws(() => store.update(id, version, {...first, path: 'other', status: 'verifying'}), conflict)
  store.update(id, version, {...first, status: 'verifying'})
  assert.throws(() => store.update(id, version, finish(first), page('C')), conflict)
  assert.equal(store.update(id, version, finish(first), page('C1')).adopted, 'C')
  assert.throws(() => store.update(id, version, finish(first), page('forged')), conflict)
  assert.equal(store.adopt(id, version, 2, first.id).revision, 3)
  const second = iteration(first.id, 2)
  store.begin(id, version, 3, second)
  store.update(id, version, {...second, status: 'verifying'})
  store.update(id, version, finish(second), page('C2'))
  const reopened = new WebVersionStore(db)
  assert.deepEqual(reopened.get(id, version), {revision: 4, adopted: first.id, iterations: [finish(first), finish(second)]})
  assert.deepEqual(reopened.recommendation(id, version), report)
  assert.deepEqual(reopened.snapshot(id, version, first.id), page('C1'))
  assert.deepEqual(reopened.snapshot(id, version, second.id), page('C2'))
  assert.equal(reopened.adopt(id, version, 4, 'A').adopted, 'A')
  assert.deepEqual(reopened.snapshot(id, version, 'C'), page('C'))
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('取消、失败与重启中断均保留上次采纳，迟到的结果无法覆盖', t => {
  const {db, store, id, version} = fixture(t)
  store.adopt(id, version, 0, 'A')
  const first = iteration('A')
  store.begin(id, version, 1, first)
  store.update(id, version, {...first, status: 'cancelling'})
  assert.throws(() => store.update(id, version, finish(first), page('late')), conflict)
  store.update(id, version, {...first, status: 'cancelled', finishedAt: now})
  const second = iteration('A', 2)
  store.begin(id, version, 2, second)
  store.update(id, version, {...second, status: 'failed', error: '空白', finishedAt: now})
  const third = iteration('A', 3)
  store.begin(id, version, 3, third)
  store.update(id, version, {...third, status: 'verifying'})
  const reopened = new WebVersionStore(db)
  const state = reopened.get(id, version)
  assert.equal(state.adopted, 'A')
  assert.deepEqual(state.iterations.map(i => i.status), ['cancelled', 'failed', 'interrupted'])
  for (const item of state.iterations) {
    assert.throws(() => reopened.adopt(id, version, 4, item.id), conflict)
    assert.throws(() => reopened.update(id, version, finish(item), page('late')), conflict)
  }
  assert.equal(reopened.begin(id, version, 4, iteration('A', 4)).revision, 5)
})

test('拒绝串轮和损坏的原版快照，候选未复查或优化字节与清单不符时整次回滚', t => {
  const {db, store, id, version} = fixture(t)
  assert.throws(() => store.get(randomUUID(), version), conflict)
  assert.throws(() => store.adopt(id, version + 'x', 0, 'A'), conflict)
  assert.throws(() => store.adopt(id, version, 0, randomUUID()), conflict)
  store.adopt(id, version, 0, 'C')
  const item = iteration()
  store.begin(id, version, 1, item)
  store.update(id, version, {...item, status: 'verifying'})
  const output = finish(item)
  const corrupt = page('corrupt')
  corrupt.hash = '0'.repeat(64)
  const count = () => db.prepare('SELECT count(*) n FROM snapshot_blobs').get()!.n
  const initial = count()
  assert.throws(() => store.update(id, version, output, corrupt), conflict)
  assert.equal(count(), initial)
  assert.throws(() => store.update(id, version, {...output, check: undefined}, page('bad')), conflict)
  assert.throws(() => store.update(id, version, {...output, check: {...output.check!, ok: false}}, page('bad')), conflict)
  store.update(id, version, output, page('C1'))
  db.exec('SAVEPOINT another_round')
  try {
    const other = completed(db)
    assert.throws(() => store.snapshot(other.id, version, 'A'), conflict)
    assert.throws(() => store.adopt(other.id, other.version, 0, item.id), conflict)
    db.prepare("UPDATE web_iterations SET report=json_set(report,'$.ok',0)").run()
    assert.throws(() => store.adopt(id, version, 2, item.id), conflict)
  } finally { db.exec('ROLLBACK TO another_round; RELEASE another_round') }
  db.prepare("UPDATE web_iterations SET manifest=json_set(manifest,'$.id','invalid')").run()
  assert.throws(() => store.adopt(id, version, 2, item.id), conflict)
  db.prepare('UPDATE snapshot_blobs SET content=zeroblob(length(content)) WHERE hash=?').run(page('C').files[0].hash)
  assert.throws(() => store.snapshot(id, version, 'C'), conflict)
  db.prepare("UPDATE candidate_snapshots SET recordedAt='bad'").run()
  assert.throws(() => store.adopt(id, version, 2, 'A'), conflict)
})
