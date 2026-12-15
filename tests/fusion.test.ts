import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import { CompetitionStore, type Competition, type Fusion } from '../server/competition-store.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexWriteRun } from '../server/native.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import type { ModelConfig } from '../shared/agents.ts'

test('融合写入、停止和验收期间若工作台异常退出，保留 A/B 记录且拒绝迟到结果', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY)')
  const store = new CompetitionStore(db)
  for (const status of ['running', 'cancelling', 'verifying'] as const) {
    const task = randomUUID()
    db.prepare('INSERT INTO tasks(id) VALUES (?)').run(task)
    const record = store.create(task, undefined, null, [
      { slot: 'A', path: 'A', branch: 'A' }, { slot: 'B', path: 'B', branch: 'B' },
    ])
    const now = new Date().toISOString()
    for (const lane of record.lanes) {
      lane.status = 'succeeded'
      lane.finishedAt = now
      store.saveExecution(record.id, lane)
    }
    store.finish(record)
    const lanes = record.candidates.map(c => ({
      slot: c.slot, candidateId: c.id, executionId: c.executions[0].id,
      sourceHash: null, elapsedMs: 0, passed: 0, results: [], error: '模拟中断恢复',
    }))
    const run = { id: randomUUID(), finishedAt: now, suiteHash: 'example', lanes,
      suite: { modulePath: 'demo.js', exportName: 'demo', cases: [{ name: 'n', args: [], expected: 1 }] } }
    assert.ok(store.saveAcceptance(record.id, null, run))
    const fusion: Fusion = { ...record.lanes[0], id: randomUUID(), path: 'C', branch: 'C', slot: 'C',
      keepA: '甲', keepB: '乙', baseRunId: run.id, sourceHashes: { A: 'a', B: 'b' }, suiteHash: run.suiteHash,
      status: 'running', model: null, reasoningEffort: null, finishedAt: null }
    assert.ok(store.beginFusion(record.id, fusion))
    assert.equal(store.beginFusion(record.id, fusion), false)
    fusion.status = status
    assert.ok(store.saveFusion(record.id, fusion))
    assert.equal(store.saveAcceptance(record.id, run.id, run), false)
    const recovered = new CompetitionStore(db).get(task)!
    assert.equal(recovered.fusion?.status, 'interrupted')
    assert.equal(recovered.workflow, 'interrupted')
    assert.equal(recovered.candidates?.find(candidate => candidate.slot === 'C')?.executions.at(-1)?.status, 'interrupted')
    assert.ok(recovered.fusion?.finishedAt)
    assert.deepEqual(recovered.acceptance, run)
    assert.deepEqual(recovered.lanes, record.lanes)
    assert.equal(store.saveFusion(record.id, fusion), false)
    assert.deepEqual(new CompetitionStore(db).get(task), recovered)
  }
})

test('融合需要授权，独立写入 C 并自动复验三路，人工选择随复测失效且可跨重启恢复', { timeout: 60_000 }, async t => {
  const parent = await realpath(tmpdir())
  // Windows 打包环境的临时根目录很长。和桌面端一样将 C 放在独立短路径下。
  const root = await mkdtemp(path.join(parent, 'aw-c-'))
  const desktopRoot = path.join(root, 'desktop')
  const project = path.join(root, 'project')
  const dataDir = path.join(root, 'data')
  const dbPath = path.join(dataDir, 'workspace.sqlite')
  const execute = promisify(execFile)
  const git = async (cwd: string, ...args: string[]) => (await execute('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], { cwd, windowsHide: true })).stdout.trim()

  const runtime = { name: 'fixture', installed: true, version: 'test' }
  const codexModel = { model: 'workspace-default', reasoningEffort: 'low' }
  const configs: Record<'A' | 'B' | 'C', ModelConfig> = {
    A: { model: 'implementation-a' },
    B: { model: 'implementation-b', reasoningEffort: 'high' },
    C: { model: 'merge-c', reasoningEffort: 'low' },
  }
  const models = [codexModel, ...Object.values(configs)].map(({ model }) => ({ model, efforts: ['low', 'high'] }))
  type Write = typeof startCodexWriteRun
  type Result = Awaited<ReturnType<Write>['done']>
  const calls: Parameters<Write>[0][] = []
  const completions = new Map<string, (result: Result) => void>()
  const startWrite: Write = input => {
    calls.push(input)
    const { promise, resolve } = Promise.withResolvers<Result>()
    completions.set(input.cwd, resolve)
    return { done: promise, cancel: () => resolve({ ok: false, cancelled: true }) }
  }
  const open = (store: Store) => createApp({
    store, dataDir, desktopRoot, defaultProjectPath: project,
    agents: nativeAgents({ runtimes: { codex: runtime, antigravity: runtime }, codexModel, models, startWrite }),
  })
  let store = new Store(dbPath)
  let app: Awaited<ReturnType<typeof open>>
  t.after(async () => {
    await app?.close()
    store.close()
    assert.equal(path.dirname(root), parent)
    assert.ok(path.basename(root).startsWith('aw-c-'))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })

  const suite = {
    modulePath: 'mirror.mjs', exportName: 'mirror',
    cases: [{ name: '保密样例九七', args: ['SAMPLE-907'], expected: '709-ELPMAS' }],
  }
  const source = {
    A: "export function mirror(valueFromA) { return [...valueFromA].reverse().join('') }\n",
    B: "export function mirror(valueFromB) { return valueFromB.split('').reverse().join('') }\n",
    C: "export function mirror(text) { return Array.from(text).reverse().join('') }\n",
  }
  const baseline = 'export function mirror() { return null }'
  const entry = (cwd: string) => path.join(cwd, suite.modulePath)
  await mkdir(project)
  await git(project, 'init', '-b', 'main')
  await writeFile(entry(project), baseline)
  await git(project, 'add', '--', suite.modulePath)
  await git(project, 'commit', '-m', 'baseline')
  app = await open(store)
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload })
  const created = await post('/api/projects/' + store.listProjects()[0].id + '/tasks', {
    title: '字符串逆序', goal: '实现 mirror', acceptance: '按相反顺序返回字符串',
  })
  assert.equal(created.statusCode, 201, created.body)
  const base = '/api/tasks/' + created.json<Task>().id
  const approved = await post(base + '/approve', {})
  assert.equal(approved.statusCode, 200, approved.body)
  const task = approved.json<Task>()
  const url = base + '/competition'
  const acceptance = base + '/acceptance'
  const fusion = base + '/fusion'
  const review = base + '/review'
  async function current() {
    const response = await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<{ competition: Competition }>().competition
  }
  async function finished(stage: 'competition' | 'fusion') {
    for (let i = 0; i < 300; i++) {
      const record = await current()
      if (stage === 'competition' ? record.finishedAt : record.fusion?.finishedAt) return record
      await delay(50)
    }
    throw new Error(stage + ' 未按时完成')
  }
  async function submit(endpoint: string, payload: Record<string, unknown>) {
    const response = await post(endpoint, payload)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<{ competition: Competition }>().competition
  }
  async function complete(cwd: string, code: string) {
    const resolve = completions.get(cwd)
    assert.ok(resolve, '没有在预期工作区启动写入 ' + cwd)
    await writeFile(entry(cwd), code)
    resolve({ ok: true, cancelled: false })
  }
  const assignments = { A: { agentId: 'codex', ...configs.A }, B: { agentId: 'codex', ...configs.B } }
  const started = await post(url, { confirmWrite: true, assignments })
  assert.equal(started.statusCode, 202, started.body)
  for (const workspace of task.workspaces) {
    assert.equal(workspace.path, path.join(desktopRoot, 'agent-workspace-' + task.id + '-' + workspace.slot, path.basename(project)))
    // A 显式选型未选档位，不能继承工作台默认的 low。
    const call = calls.find(item => item.cwd === workspace.path)
    assert.deepEqual(call?.codexModel, configs[workspace.slot])
    await complete(workspace.path, source[workspace.slot])
  }
  const original = await finished('competition')
  assert.equal(original.status, 'succeeded')
  assert.equal(original.model, null)
  assert.equal(original.reasoningEffort, null)
  for (const workspace of task.workspaces) {
    const execution = original.candidates.find(candidate => candidate.slot === workspace.slot)?.executions[0]
    const config = configs[workspace.slot]
    assert.ok(execution)
    assert.equal(execution.agentId, 'codex')
    assert.equal(execution.model, config.model)
    assert.equal(execution.reasoningEffort, config.reasoningEffort ?? null)
  }
  assert.equal(original.workflow, 'awaiting_verification')
  assert.deepEqual(original.target, { branch: 'main', head: task.baseCommit })
  const check = { competitionId: original.id, suite, confirmRun: true }
  const first = (await submit(acceptance, { ...check, expectedRunId: null })).acceptance
  assert.ok(first)
  assert.deepEqual(first.lanes.map(l => [l.slot, l.passed]), [['A', 1], ['B', 1]])
  const direct = await submit(review, { competitionId: original.id, expectedRunId: first.id, expectedReviewId: null, choice: 'B' })
  assert.equal(direct.review?.choice, 'B')
  assert.equal(direct.review.snapshotId, first.lanes.find(lane => lane.slot === 'B')?.snapshot?.id)
  assert.equal(direct.fusion, undefined)

  const request = {
    competitionId: original.id, expectedRunId: first.id, confirmWrite: true,
    assignment: { agentId: 'codex', ...configs.C },
    keepA: '保留字符展开的写法', keepB: '保留逆序处理步骤',
  }
  assert.equal((await post(fusion, { ...request, confirmWrite: false })).statusCode, 400)
  assert.equal((await post(fusion, { ...request, expectedRunId: randomUUID() })).statusCode, 409)
  const c = path.join(desktopRoot, 'agent-workspace-' + task.id, path.basename(project))
  for (const [assignment, expected] of [
    [{ agentId: 'antigravity' }, 409],
    [{ ...request.assignment, model: 'unknown-model' }, 400],
    [{ ...request.assignment, reasoningEffort: 'unknown-effort' }, 400],
  ] as const) {
    const rejected = await post(fusion, { ...request, assignment })
    assert.equal(rejected.statusCode, expected, rejected.body)
    assert.equal((await current()).fusion, undefined)
  }
  await assert.rejects(realpath(c), { code: 'ENOENT' })
  assert.equal(calls.length, 2)
  const concurrent = await Promise.all([post(fusion, request), post(fusion, request)])
  assert.deepEqual(concurrent.map(r => r.statusCode).sort(), [202, 409], concurrent.map(r => r.body).join('\n'))
  const active = concurrent.find(r => r.statusCode === 202)!.json<{ competition: Competition }>().competition
  assert.ok(active.fusion)
  assert.equal((await post(acceptance, { ...check, expectedRunId: first.id })).statusCode, 409)
  assert.equal(calls.length, 3)
  assert.equal((await post(fusion + '/cancel', { fusionId: randomUUID() })).statusCode, 409)
  assert.equal((await post(url + '/cancel', {})).statusCode, 409)
  const { cwd, prompt } = calls[2]
  assert.deepEqual(calls[2].codexModel, configs.C)
  assert.equal(cwd, c)
  assert.equal(active.fusion.path, cwd)
  assert.ok(task.workspaces.every(w => w.path !== cwd && w.branch !== active.fusion?.branch))
  assert.equal(active.fusion.branch, 'agent-workspace/' + task.id + '/C')
  assert.equal(await git(c, 'branch', '--show-current'), active.fusion.branch)
  assert.equal(await git(c, 'rev-parse', 'HEAD'), task.baseCommit)
  assert.equal(await readFile(entry(c), 'utf8'), baseline)
  for (const part of ['mirror(valueFromA)', 'mirror(valueFromB)', request.keepA, request.keepB]) {
    assert.ok(prompt.includes(part), '融合缺少输入 ' + part)
  }
  const [hidden] = suite.cases
  for (const part of [hidden.name, ...hidden.args, hidden.expected]) assert.ok(!prompt.includes(part), '验收用例泄露到融合提示词')
  await complete(c, source.C)
  const merged = await finished('fusion')
  assert.equal(merged.fusion?.id, active.fusion.id)
  assert.equal(merged.fusion.status, 'succeeded', merged.fusion.error ?? '')
  assert.equal(merged.workflow, 'awaiting_review')
  assert.equal(merged.review, undefined)
  assert.deepEqual(merged.history?.find(item => item.id === first.id)?.review, direct.review)
  assert.equal(merged.fusion.baseRunId, first.id)
  assert.equal(merged.fusion.suiteHash, first.suiteHash)
  assert.deepEqual(merged.fusion.sourceHashes, Object.fromEntries(first.lanes.map(l => [l.slot, l.sourceHash])))
  assert.deepEqual(merged.fusion.files.map(f => f.path), [suite.modulePath])
  assert.deepEqual(merged.lanes, original.lanes)
  assert.deepEqual(merged.target, original.target)
  assert.deepEqual(merged.candidates?.filter(candidate => candidate.kind === 'implementation'), original.candidates)
  const candidateC = merged.candidates?.find(candidate => candidate.slot === 'C')
  assert.ok(candidateC)
  assert.equal(candidateC.kind, 'fusion')
  assert.equal(candidateC.path, c)
  assert.equal(candidateC.branch, active.fusion.branch)
  const executionC = candidateC.executions.at(-1)
  assert.equal(executionC?.status, 'succeeded')
  assert.equal(executionC.agentId, 'codex')
  assert.equal(executionC.model, configs.C.model)
  assert.equal(executionC.reasoningEffort, configs.C.reasoningEffort)
  assert.equal(merged.fusion.model, configs.C.model)
  assert.equal(merged.fusion.reasoningEffort, configs.C.reasoningEffort)
  const automatic = merged.acceptance
  assert.ok(automatic)
  assert.notEqual(automatic.id, first.id)
  assert.equal(automatic.suiteHash, first.suiteHash)
  assert.deepEqual(automatic.suite, suite)
  assert.deepEqual(automatic.lanes.map(l => [l.slot, l.passed, l.results[0]?.status]), [
    ['A', 1, 'passed'], ['B', 1, 'passed'], ['C', 1, 'passed'],
  ])
  for (const lane of automatic.lanes) {
    const candidate = merged.candidates?.find(item => item.slot === lane.slot)
    assert.ok(candidate && lane.snapshot)
    assert.equal(lane.candidateId, candidate.id)
    assert.ok(lane.executionId)
    assert.equal(lane.executionId, candidate.executions.at(-1)?.id)
    assert.equal(lane.sourceHash, createHash('sha256').update(source[lane.slot as keyof typeof source]).digest('hex'))
    assert.equal(lane.snapshot.baseCommit, task.baseCommit)
    assert.deepEqual(lane.snapshot.files.map(file => [file.path, file.hash]), [[suite.modulePath, lane.sourceHash]])
  }

  const decision = { competitionId: original.id, expectedRunId: automatic.id, expectedReviewId: null, choice: 'C' }
  assert.equal((await post(review, { ...decision, expectedRunId: first.id })).statusCode, 409)
  const deferred = await submit(review, { ...decision, choice: 'defer' })
  assert.equal(deferred.review?.choice, 'defer')
  assert.equal(deferred.workflow, 'deferred')
  assert.equal((await post(base + '/merge/preview', { operation: 'merge', reviewId: deferred.review.id })).statusCode, 409)
  assert.equal((await post(review, decision)).statusCode, 409)
  const selected = await submit(review, { ...decision, expectedReviewId: deferred.review.id })
  assert.equal(selected.review?.choice, 'C')
  assert.equal(selected.workflow, 'selected')
  const snapshotC = automatic.lanes.find(lane => lane.slot === 'C')?.snapshot
  assert.ok(snapshotC)
  assert.equal(selected.review.runId, automatic.id)
  assert.equal(selected.review.candidateId, candidateC.id)
  assert.equal(selected.review.snapshotId, snapshotC.id)
  assert.equal(selected.review.snapshotHash, snapshotC.hash)
  assert.equal(selected.review.targetBranch, 'main')
  assert.equal(selected.review.targetHead, task.baseCommit)
  const proposalC = await post(base + '/merge/preview', { operation: 'merge', reviewId: selected.review.id })
  assert.equal(proposalC.statusCode, 200, proposalC.body)
  const planC = proposalC.json().preview
  assert.equal(planC.choice, 'C')
  assert.equal(planC.snapshotHash, snapshotC.hash)
  assert.deepEqual(planC.conflicts, [])
  assert.match(planC.files[0].patch, /Array\.from/)
  assert.equal(await readFile(entry(project), 'utf8'), baseline)
  // 复测必须重新读取 C，旧决定不能继续代表新结果。
  await writeFile(entry(c), 'export function mirror(text) { return text }\n')
  const drifted = await post(review, { ...decision, expectedReviewId: selected.review.id })
  assert.equal(drifted.statusCode, 409)
  assert.match(drifted.json().error, /变化/)
  const retested = await submit(acceptance, { ...check, expectedRunId: automatic.id })
  assert.ok(retested.fusion && !retested.review)
  assert.equal(retested.workflow, 'awaiting_review')
  assert.deepEqual(retested.candidates, merged.candidates)
  assert.deepEqual(retested.lanes, original.lanes)
  const latest = retested.acceptance
  assert.ok(latest)
  assert.notEqual(latest.id, automatic.id)
  assert.deepEqual(retested.history?.map(item => item.id), [latest.id, automatic.id, first.id])
  assert.deepEqual(retested.history?.find(item => item.id === automatic.id)?.review, selected.review)
  const historyUrl = acceptance + '/' + automatic.id
  const history = await app.inject(historyUrl)
  assert.equal(history.statusCode, 200, history.body)
  assert.deepEqual(history.json(), { run: automatic, review: selected.review, reviews: [deferred.review, selected.review] })
  const newSnapshotC = latest.lanes.find(lane => lane.slot === 'C')?.snapshot
  assert.ok(newSnapshotC)
  assert.notEqual(newSnapshotC.id, snapshotC.id)
  assert.notEqual(newSnapshotC.hash, snapshotC.hash)
  assert.deepEqual(latest.lanes.map(l => [l.slot, l.passed, l.results[0]?.status]), [
    ['A', 1, 'passed'], ['B', 1, 'passed'], ['C', 0, 'failed'],
  ])
  const updated = { ...decision, expectedRunId: latest.id }
  assert.equal((await post(review, updated)).statusCode, 409)
  const accepted = await submit(review, { ...updated, choice: 'A' })
  assert.equal(accepted.review?.choice, 'A')
  assert.equal(accepted.review.snapshotId, latest.lanes.find(lane => lane.slot === 'A')?.snapshot?.id)
  assert.equal((await post(base + '/merge/confirm', { operation: 'merge', reviewId: selected.review.id,
    previewId: planC.id, expectedHead: task.baseCommit, confirm: true })).statusCode, 409)
  assert.equal(await git(project, 'status', '--porcelain'), '')
  assert.equal(await git(project, 'rev-parse', 'HEAD'), task.baseCommit)
  assert.equal(await readFile(entry(project), 'utf8'), baseline)
  for (const workspace of task.workspaces) {
    assert.equal(await readFile(entry(workspace.path), 'utf8'), source[workspace.slot])
    assert.equal(await git(workspace.path, 'rev-parse', 'HEAD'), task.baseCommit)
  }
  await app.close()
  store.close()
  store = new Store(dbPath)
  app = await open(store)
  assert.deepEqual(await current(), accepted)
  assert.deepEqual((await app.inject(historyUrl)).json(), history.json())
  // A/B 执行后新增共同交接不应自动套用旧验收。
  assert.equal((await post(base + '/handoffs', { target: 'both', text: '需求有变', expectedRevision: 0 })).statusCode, 200)
  const staleHandoff = await post(base + '/merge/preview', { operation: 'merge', reviewId: accepted.review.id })
  assert.equal(staleHandoff.statusCode, 200, staleHandoff.body)
  assert.equal(staleHandoff.json().preview.id, null)
  assert.match(staleHandoff.json().preview.conflicts.join(' '), /共同交接/)
  assert.equal(calls.length, 3)
})
