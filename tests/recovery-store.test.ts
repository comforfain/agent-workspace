import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { linePatch, snapshotHash, textLines, type CandidateSnapshot } from '../server/competition-diff.ts'
import { CompetitionStore, type Fusion } from '../server/competition-store.ts'
import { WebVersionStore } from '../server/web-version-store.ts'
import { recoveryCandidate, recoveryFusion } from '../shared/recovery.ts'
import type { AutomaticCheck } from '../shared/automatic.ts'

const base = 'b'.repeat(40)
const timeout = 'Codex 运行超过 15 分钟'

function snapshot(slot: string): CandidateSnapshot {
  const content = Buffer.from('export default () => <h1>清单 ' + slot + '</h1>\r\n')
  const files: CandidateSnapshot['files'] = [{path: 'Preview.tsx', status: 'added', mode: '100644',
    content, hash: createHash('sha256').update(content).digest('hex')}]
  return {baseCommit: base, hash: snapshotHash(base, files), files}
}

function fixture(t: TestContext, failed = 'A') {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY, status TEXT, baseCommit TEXT);
    CREATE TABLE task_workspaces(taskId TEXT, slot TEXT, path TEXT, branch TEXT);
    CREATE TABLE task_handoffs(taskId TEXT);`)
  db.prepare('INSERT INTO tasks VALUES (?,?,?)').run('task', 'ready', base)
  const store = new CompetitionStore(db)
  store.checkTarget('task', base, {branch: 'main', head: base})
  const slots = ['A', 'B']
  const checks: AutomaticCheck[] = slots.map(slot => ({slot, ok: true, detail: '', trials: []}))
  const snapshots = new Map(slots.map(slot => [slot, snapshot(slot)]))
  for (const slot of slots) db.prepare('INSERT INTO task_workspaces VALUES (?,?,?,?)').run('task', slot, slot, slot)
  const round = store.create('task', new Map(slots.map(slot => [slot, {agentId: 'codex', model: 'test-' + slot, reasoningEffort: 'low'}])))
  for (const lane of round.lanes) {
    const files = snapshots.get(lane.slot)!.files.map(({path, status, content}) => ({
      path, status, patch: linePatch([], textLines(content!)!, path, status),
    }))
    assert.ok(store.saveExecution(round.id, {...lane, files, nativeSessionId: randomUUID(), summary: '已生成网页',
      usage: {inputTokens: 25, outputTokens: 41}, commands: [{command: 'dummy', exitCode: 0}],
      status: lane.slot === failed ? 'failed' : 'succeeded', error: lane.slot === failed ? timeout : null,
      finishedAt: new Date().toISOString()}))
  }
  store.finish(round)
  return {db, store, record: store.get('task')!, snapshots, checks}
}

test('仅允许有完成凭证、可核对完整新增文本的单路超时', t => {
  const {record} = fixture(t)
  const candidate = recoveryCandidate(record)!
  assert.equal(candidate.slot, 'A')
  const [execution] = candidate.executions
  for (const error of ['Codex 已返回结果，但进程在 30 秒内未正常退出。', 'Codex 已退出，但标准输出未结束，无法确认结果完整。']) {
    candidate.executions = [{...execution, error}]
    assert.equal(recoveryCandidate(record), candidate)
  }
  for (const partial of [{nativeSessionId: null}, {usage: null}, {summary: ' '}, {error: '其他错误'},
    {files: [{...execution.files[0], truncated: true}]}, {files: [{...execution.files[0], patch: '二进制'}]}]) {
    candidate.executions = [{...execution, ...partial}]
    assert.equal(recoveryCandidate(record), undefined)
  }
  candidate.executions = [execution]
  assert.equal(recoveryCandidate({...record, handoffRevision: 1}), undefined)
  assert.equal(recoveryCandidate({...record, candidates: record.candidates.toReversed()}), undefined)
})

test('复核只追加本机记录，原错误和用量保持不变，重启也不能再领取', t => {
  const {db, store, record, snapshots, checks} = fixture(t, 'B')
  const next = store.recoverWebPair(record, snapshots, checks)
  assert.equal(next.status, 'succeeded')
  assert.deepEqual(next.candidates[0], record.candidates[0])
  const [first, local] = next.candidates[1].executions
  assert.deepEqual(first, record.candidates[1].executions[0])
  assert.equal(first.error, timeout)
  assert.equal(local.status, 'succeeded')
  assert.equal(local.recoveredFrom, first.id)
  assert.equal(local.model, first.model)
  assert.equal(local.nativeSessionId, null)
  assert.equal(local.usage, null)
  assert.deepEqual(local.commands, [])
  assert.match(local.summary, /本机复核/)
  const reopened = new CompetitionStore(db)
  assert.deepEqual(reopened.get('task'), next)
  assert.equal(reopened.originalSnapshot('task', next.candidates[1].id), undefined)
  assert.throws(() => reopened.recoverWebPair(record, snapshots, checks), {statusCode: 409})
  assert.equal(db.prepare("SELECT COUNT(*) n FROM candidate_snapshots WHERE id LIKE 'original:%'").get()!.n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM candidate_executions').get()!.n, 3)
})

function failedFusion(t: TestContext) {
  const {db, store, record, snapshots, checks} = fixture(t)
  const next = store.recoverWebPair(record, snapshots, checks)
  const local = next.candidates[0].executions.at(-1)!
  const inputs = new Map(next.candidates.map(candidate => [candidate.id, snapshots.get(candidate.slot)!]))
  const fusion: Fusion = {
    id: randomUUID(), slot: 'C', kind: 'web', path: 'C', branch: 'C', model: local.model, reasoningEffort: local.reasoningEffort,
    startedAt: '2026-01-02T03:04:05.000Z', finishedAt: null, nativeSessionId: null, status: 'running', usage: null,
    summary: '', error: null, commands: [], files: [], baseRunId: null, suiteHash: null,
    sourceHashes: {A: snapshots.get('A')!.hash, B: snapshots.get('B')!.hash}, keepA: '布局', keepB: '交互',
  }
  assert.ok(store.beginFusion(next.id, fusion, inputs))
  assert.equal(db.prepare("SELECT COUNT(*) n FROM candidate_snapshots WHERE id LIKE 'web:%'").get()!.n, 2)
  const output = snapshot('C')
  const files = output.files.map(({path, status, content}) => ({
    path, status, patch: linePatch([], textLines(content!)!, path, status),
  }))
  assert.ok(store.saveFusion(next.id, {...fusion, status: 'failed', finishedAt: '2026-01-02T03:04:36.000Z',
    files, error: 'Codex 已返回结果，但进程在 30 秒内未正常退出。', nativeSessionId: randomUUID(), summary: '已融合',
    usage: {inputTokens: 20, outputTokens: 50}, commands: [{command: 'dummy', exitCode: 0}]}))
  snapshots.set('C', output)
  checks.push({slot: 'C', ok: true, detail: '', trials: []})
  return {db, store, record: store.get('task')!, snapshots, checks}
}

test('C 复核继承已复核的 A，保留原始失败凭证，复查版本可读取和采纳且不可重放', t => {
  const {db, store, record, snapshots, checks} = failedFusion(t)
  assert.equal(recoveryFusion(record)?.slot, 'C')
  const next = store.recoverWebFusion(record, snapshots, checks)
  assert.equal(next.workflow, 'web_checked')
  assert.equal(recoveryFusion(next), undefined)
  assert.deepEqual(next.candidates.slice(0, 2), record.candidates.slice(0, 2))
  const [original, local] = next.candidates[2].executions
  assert.deepEqual(original, record.candidates[2].executions[0])
  assert.equal(local.recoveredFrom, original.id)
  assert.equal(local.usage, null)
  assert.equal(local.nativeSessionId, null)
  assert.deepEqual(local.commands, [])
  assert.equal(next.fusion!.id, local.id)
  assert.equal(next.fusion!.status, 'succeeded')
  assert.deepEqual(next.fusion!.checks, checks)
  const version = next.fusion!.version!
  assert.deepEqual(JSON.parse(version), next.candidates.map(c => [c.id, c.executions.at(-1)!.id, snapshots.get(c.slot)!.hash]))
  const reopened = new CompetitionStore(db)
  assert.deepEqual(reopened.get('task'), next)
  assert.throws(() => reopened.recoverWebFusion(record, snapshots, checks), {statusCode: 409})
  const versions = new WebVersionStore(db)
  for (const [slot, page] of snapshots) assert.deepEqual(versions.snapshot(next.id, version, slot), page)
  versions.saveRecommendation(next.id, version, {model: 'fixture', size: 'layout', runId: version, choice: 'C',
    reason: '清楚', caution: '检查标题', comparison: checks.map(({slot}) => ({slot, visual: '布局', code: '交互'}))})
  assert.equal(versions.recommendation(next.id, version)?.choice, 'C')
  assert.equal(versions.adopt(next.id, version, 0, 'C').adopted, 'C')
  assert.throws(() => versions.adopt(next.id, version, 0, 'C'), {statusCode: 409})
  const iteration = {id: randomUUID(), number: 1, baseId: 'C', request: '调整标题', path: '优化', model: 'fixture',
    reasoningEffort: 'low', startedAt: new Date().toISOString(), status: 'running' as const, finishedAt: null, error: null}
  versions.begin(next.id, version, 1, iteration)
  versions.update(next.id, version, {...iteration, status: 'verifying'})
  versions.update(next.id, version, {...iteration, status: 'succeeded', finishedAt: new Date().toISOString(),
    check: {...checks[2], slot: '优化 1'}}, snapshot('优化'))
  assert.deepEqual(versions.snapshot(next.id, version, iteration.id), snapshot('优化'))
  db.prepare('UPDATE candidate_executions SET startedAt=? WHERE id=?').run(local.startedAt, original.id)
  assert.throws(() => versions.get(next.id, version), {statusCode: 409})
  db.prepare('UPDATE candidate_executions SET startedAt=? WHERE id=?').run(original.startedAt, original.id)
  db.prepare("UPDATE candidate_executions SET report=json_set(report,'$.recoveredFrom',?) WHERE id=?")
    .run(record.candidates[0].executions[0].id, local.id)
  assert.throws(() => versions.get(next.id, version), {statusCode: 409})
})

test('C 复核拒绝凭证不足、来源变化、快照损坏和检查未通过，错误不保留部分写入', t => {
  const {db, store, record, snapshots, checks} = failedFusion(t)
  const fusion = record.fusion!
  for (const partial of [{error: '其他错误'}, {usage: null}, {nativeSessionId: null}, {checks}, {version: '旧版'},
    {sourceHashes: {A: '', B: fusion.sourceHashes.B}}]) {
    assert.equal(recoveryFusion({...record, fusion: {...fusion, ...partial}}), undefined)
  }
  const refuse = () => {
    assert.throws(() => store.recoverWebFusion(record, snapshots, checks), {statusCode: 409})
    assert.equal(store.get('task')!.fusion!.status, 'failed')
    assert.equal(db.prepare("SELECT count(*) n FROM candidate_snapshots WHERE id LIKE 'web:%'").get()!.n, 2)
    assert.equal(db.prepare('SELECT count(*) n FROM candidate_executions').get()!.n, 4)
  }
  checks[0].ok = false
  refuse()
  checks[0].ok = true
  snapshots.set('C', snapshot('替换'))
  refuse()
  snapshots.set('C', {...snapshot('C'), hash: '0'.repeat(64)})
  refuse()
  snapshots.set('C', snapshot('C'))
  snapshots.get('A')!.files[0].content!.fill(0)
  refuse()
  snapshots.set('A', snapshot('A'))
  db.prepare("UPDATE task_workspaces SET branch='other' WHERE slot='B'").run()
  refuse()
  db.prepare("UPDATE task_workspaces SET branch='B' WHERE slot='B'").run()
  db.prepare("UPDATE candidate_snapshots SET recordedAt='other' WHERE id=?")
    .run('web:' + record.candidates[0].executions.at(-1)!.id)
  refuse()
})

test('第二版被替换、摘要错误、交互检查异常或任务发生变化时不产生部分复核记录', t => {
  const {db, store, record, snapshots, checks} = fixture(t)
  const refuse = () => {
    assert.throws(() => store.recoverWebPair(record, snapshots, checks), {statusCode: 409})
    assert.equal(store.get('task')!.status, 'partial')
    assert.equal(db.prepare('SELECT count(*) n FROM candidate_snapshots').get()!.n, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM snapshot_blobs').get()!.n, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM candidate_executions').get()!.n, 2)
  }
  snapshots.set('B', snapshot('替换'))
  refuse()
  snapshots.set('B', {...snapshot('B'), hash: '0'.repeat(64)})
  refuse()
  snapshots.set('B', snapshot('B'))
  checks[1].trials.push({kind: 'button', ordinal: 1, outcome: 'error'})
  refuse()
  checks[1].trials = []
  record.candidates[1].executions[0].summary = '篡改'
  refuse()
  record.candidates[1].executions[0].summary = '已生成网页'
  db.prepare('INSERT INTO task_handoffs VALUES (?)').run('task')
  refuse()
})
