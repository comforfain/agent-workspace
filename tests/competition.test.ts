import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { AgentResult } from '../server/agents.ts'
import type { Competition } from '../server/competition-store.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexWriteRun } from '../server/native.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'

// 复测只更新验收、审查和派生阶段。原始候选、执行记录和目标分支必须保持原样。
function implementation({ acceptance, history, review, workflow, ...original }: Competition) {
  return original
}

test('并行写授权、基准预检、跨会话占位、真实 Git 差异、双路统一验收及执行恢复', { timeout: 60000 }, async t => {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(path.join(parent, 'aw-ab-'))
  const project = path.join(root, 'project')
  const dataDir = path.join(root, 'data')
  await mkdir(project)
  const git = (...args: string[]) => promisify(execFile)('git', ['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',
    '-c','user.name=Workspace QA','-c','user.email=qa@localhost',...args], { cwd: project, windowsHide: true })
  await git('init', '-b', 'main')
  await writeFile(path.join(project, 'demo.txt'), 'baseline\n')
  await git('add', '--', 'demo.txt')
  await git('commit', '-m', 'baseline')
  const dbPath = path.join(dataDir, 'workspace.sqlite')
  const store = new Store(dbPath)
  let closed = false
  const runtime = { name: 'fixture', installed: true, version: 'test' }
  const calls: Parameters<typeof startCodexWriteRun>[0][] = []
  const completions = new Map<string, (result: AgentResult) => void>()
  const codexModel = { model: 'configured-model', reasoningEffort: 'low' }
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime }, codexModel,
    models: [{ model: codexModel.model, efforts: ['low', 'high'] }],
    startRun() { throw new Error('并行实现占满名额时不应启动会话') },
    startWrite(input) {
      calls.push(input)
      const slot = path.basename(input.cwd)
      const {promise, resolve} = Promise.withResolvers<AgentResult>()
      completions.set(slot, resolve)
      return { done: promise, cancel: () => resolve({ok:false,cancelled:true}) }
    },
  })
  const app = await createApp({ store, defaultProjectPath: project, dataDir, agents })
  t.after(async () => {
    if (!closed) { await app.close(); store.close() }
    assert.equal(path.dirname(root), parent)
    assert.ok(path.basename(root).startsWith('aw-ab-'))
    await rm(root, {recursive:true, force:true, maxRetries:3})
  })
  const post = (url:string, payload:Record<string,unknown> = {}) => app.inject({method:'POST',url,payload})
  const tasks = '/api/projects/' + store.listProjects()[0].id + '/tasks'
  const taskDraft = {title:'并行实现',goal:'写入两个字',acceptance:'文本非空'}
  async function newTask() {
    const response = await post(tasks,taskDraft)
    assert.equal(response.statusCode,201,response.body)
    const base = '/api/tasks/' + response.json<Task>().id
    const approved = await post(base + '/approve')
    assert.equal(approved.statusCode,200,approved.body)
    return { base, url:base + '/competition', task:approved.json<Task>() }
  }
  const {base,url,task} = await newTask()
  assert.equal((await app.inject(url)).json().competition, null)
  assert.equal((await post(url)).statusCode,400)
  const lanePath = task.workspaces[0].path
  const original = await readFile(path.join(lanePath,'demo.txt'))
  await writeFile(path.join(lanePath,'demo.txt'),'existing user edit\n')
  assert.equal((await post(url,{confirmWrite:true})).statusCode,409)
  assert.equal(calls.length,0)
  assert.equal(await readFile(path.join(lanePath,'demo.txt'),'utf8'),'existing user edit\n')
  await writeFile(path.join(lanePath,'demo.txt'),original)
  await post(base + '/handoffs',{target:'both',text:'共同需求',expectedRevision:0})
  await post(base + '/handoffs',{target:'A',text:'单独私有交接',expectedRevision:1})
  assert.equal((await post(url,{confirmWrite:true, expectedHandoffRevision:'0'})).statusCode,400)
  assert.equal((await post(url,{confirmWrite:true, expectedHandoffRevision:0})).statusCode,409)
  assert.equal(calls.length,0)
  // 路线 A 有效、B 无效时必须整组拒绝，不能先启动 A 或留下半轮执行记录。
  const A = { agentId: 'codex', ...codexModel }
  for (const [assignments, expected] of [
    [{ A }, 400],
    [{ A, B: { agentId: 'antigravity' } }, 409],
    [{ A, B: { ...A, model: 'unknown-model' } }, 400],
    [{ A, B: { ...A, reasoningEffort: 'unknown-effort' } }, 400],
  ] as const) {
    const rejected = await post(url, { confirmWrite: true, assignments })
    assert.equal(rejected.statusCode, expected, rejected.body)
    assert.equal(calls.length, 0)
    assert.equal((await app.inject(url)).json().competition, null)
  }
  // 未传分配时两路都沿用工作台默认值，并且拒绝的请求没有占用名额。
  const both = await Promise.all([post(url,{confirmWrite:true}),post(url,{confirmWrite:true})])
  assert.deepEqual(both.map(r=>r.statusCode).sort(),[202,409],both.map(r=>r.body).join('\n'))
  assert.equal(calls.length,2)
  assert.deepEqual(calls.map(call => call.codexModel), [codexModel, codexModel])
  assert.equal(calls[0].prompt,calls[1].prompt)
  assert.match(calls[0].prompt,/共同需求/)
  assert.doesNotMatch(calls[0].prompt,/单独私有交接/)
  const acceptanceUrl = base + '/acceptance'
  const competitionId = (await app.inject(url)).json<{competition: Competition}>().competition.id
  const suite = { modulePath: 'add.mjs', exportName: 'add', cases: [{ name: '两数相加', args: [4, 2], expected: 6 }] }
  const acceptanceRequest = { competitionId, suite, expectedRunId: null, confirmRun: true }
  assert.equal((await post(acceptanceUrl, acceptanceRequest)).statusCode, 409)
  const readOnly = (await post(base + '/workspaces/A/session')).json()
  assert.equal((await post('/api/sessions/' + readOnly.id + '/messages',{text:'chat'})).statusCode,409)
  for (const call of calls) {
    const slot = path.basename(call.cwd)
    assert.equal(call.cwd,task.workspaces.find(w=>w.slot===slot)!.path)
    await writeFile(path.join(call.cwd,'demo.txt'),slot + ' distinct output\n')
    call.onEvent({kind:'assistant',text:slot + ' finished'})
    call.onCommand?.({command:'node --test',exitCode:slot==='A'?0:1})
    call.onUsage?.({inputTokens:12,outputTokens:5})
    // 两路都返回收尾错误，但只有原生适配器确认完整结束的那路可以核对并留用文件。
    completions.get(slot)!({ok:false, cancelled:false, error:'Codex 已返回结果，但进程在 30 秒内未正常退出。',
      ...(slot === 'A' && {exitTimedOut: true})})
  }
  async function result(address:string) {
    for (let i=0;i<450;i++) {
      const record = (await app.inject(address)).json<{competition:Competition}>().competition
      if (record.finishedAt) return record
      await delay(50)
    }
    throw new Error('工作区结果未按时完成')
  }
  const record = await result(url)
  assert.equal(record.status,'partial')
  assert.deepEqual(record.lanes.map(lane => [lane.status, lane.exitTimedOut]), [['succeeded', true], ['failed', undefined]])
  assert.equal(record.workflow, 'failed')
  assert.deepEqual(record.target, { branch: 'main', head: task.baseCommit })
  assert.deepEqual(record.history, [])
  assert.deepEqual(record.candidates?.map(c => [c.slot, c.kind, c.path, c.branch]),
    task.workspaces.map(w => [w.slot, 'implementation', w.path, w.branch]))
  assert.equal(record.model, codexModel.model)
  assert.equal(record.reasoningEffort, codexModel.reasoningEffort)
  for (const candidate of record.candidates) {
    const execution = candidate.executions[0]
    assert.equal(execution.agentId, 'codex')
    assert.equal(execution.model, codexModel.model)
    assert.equal(execution.reasoningEffort, codexModel.reasoningEffort)
  }
  assert.equal(record.handoffRevision,1)
  for (const lane of record.lanes) {
    assert.deepEqual(lane.files.map(f=>f.path),['demo.txt'])
    assert.ok(lane.files[0].patch.includes(lane.slot + ' distinct output'))
    assert.equal(lane.commands[0].exitCode,lane.slot === 'A'?0:1)
    assert.equal(lane.usage?.outputTokens,5)
  }
  assert.equal(await readFile(path.join(project,'demo.txt'),'utf8'),'baseline\n')
  assert.equal((await post(url,{confirmWrite:true})).statusCode,409)
  assert.equal((await post(url + '/cancel')).statusCode,409)
  for (const invalid of [
    { confirmRun: false },
    { suite: { ...suite, modulePath: '../add.mjs' } },
    { suite: { ...suite, cases: [] } },
  ]) {
    const response = await post(acceptanceUrl, { ...acceptanceRequest, ...invalid })
    assert.equal(response.statusCode, 400, response.body)
  }
  assert.deepEqual(store.competitions.get(task.id), record)

  // 执行结束后补入模块，确保验收读取当前磁盘内容，同时保留原始执行记录和差异。
  const moduleFor = (slot: 'A' | 'B') => path.join(task.workspaces.find(w => w.slot === slot)!.path, suite.modulePath)
  const codeA = 'export function add(a, b) { return a + b }\n'
  await writeFile(moduleFor('A'), codeA)
  const concurrent = await Promise.all([post(acceptanceUrl, acceptanceRequest), post(acceptanceUrl, acceptanceRequest)])
  assert.deepEqual(concurrent.map(r => r.statusCode).sort(), [200, 409], concurrent.map(r => r.body).join('\n'))
  const firstRecord = concurrent.find(r => r.statusCode === 200)!.json<{competition: Competition}>().competition
  const firstRun = firstRecord.acceptance
  assert.ok(firstRun)
  assert.deepEqual(implementation(firstRecord), implementation(record))
  assert.equal(firstRecord.workflow, 'awaiting_review')
  assert.deepEqual(firstRecord.history?.map(item => item.id), [firstRun.id])
  assert.deepEqual(firstRun.suite, suite)
  assert.equal(firstRun.lanes.length, 2)
  const firstA = firstRun.lanes.find(l => l.slot === 'A')!
  const missingB = firstRun.lanes.find(l => l.slot === 'B')!
  const candidateA = record.candidates?.find(c => c.slot === 'A')
  assert.ok(candidateA && firstA.snapshot)
  assert.equal(firstA.candidateId, candidateA.id)
  assert.equal(firstA.executionId, candidateA.executions.at(-1)?.id)
  assert.ok(firstA.executionId)
  assert.equal(firstA.snapshot.baseCommit, task.baseCommit)
  assert.match(firstA.snapshot.hash, /^[0-9a-f]{64}$/)
  assert.deepEqual(firstA.snapshot.files.map(file => file.path).sort(), ['add.mjs', 'demo.txt'])
  assert.ok(firstA.snapshot.files.every(file => !Object.hasOwn(file, 'content')))
  assert.equal(firstA.sourceHash, createHash('sha256').update(codeA).digest('hex'))
  assert.equal(firstA.snapshot.files.find(file => file.path === suite.modulePath)?.hash, firstA.sourceHash)
  assert.equal(firstA.passed, 1)
  assert.equal(firstA.results[0].status, 'passed')
  assert.equal(missingB.sourceHash, null)
  assert.equal(missingB.passed, 0)
  assert.ok(missingB.error)
  assert.equal((await post(acceptanceUrl, acceptanceRequest)).statusCode, 409)

  // 直接选择 A/B 不依赖融合。相同提交上的另一条分支也不能接收原目标的审查意向。
  const reviewUrl = base + '/review'
  const decision = { competitionId, expectedRunId: firstRun.id, expectedReviewId: null, choice: 'A' }
  assert.equal((await post(reviewUrl, { ...decision, choice: 'B' })).statusCode, 409)
  await git('switch', '-c', 'different-target')
  assert.equal((await git('rev-parse', 'HEAD')).stdout.trim(), task.baseCommit)
  const moved = await post(reviewUrl, decision)
  assert.equal(moved.statusCode, 409, moved.body)
  assert.match(moved.json().error, /目标分支/)
  await git('switch', 'main')
  const selected = await post(reviewUrl, decision)
  assert.equal(selected.statusCode, 200, selected.body)
  const chosen = selected.json<{ competition: Competition }>().competition
  assert.equal(chosen.workflow, 'selected')
  assert.equal(chosen.fusion, undefined)
  assert.deepEqual(implementation(chosen), implementation(record))
  const review = chosen.review
  assert.ok(review)
  assert.equal(review.choice, 'A')
  assert.equal(review.runId, firstRun.id)
  assert.equal(review.candidateId, candidateA.id)
  assert.equal(review.snapshotId, firstA.snapshot.id)
  assert.equal(review.snapshotHash, firstA.snapshot.hash)
  assert.equal(review.targetBranch, 'main')
  assert.equal(review.targetHead, task.baseCommit)

  // 验收模块字节未变，单独修改另一个输出文件也必须令旧快照失效。
  await writeFile(path.join(candidateA.path, 'demo.txt'), 'changed after verification\n')
  assert.equal(await readFile(moduleFor('A'), 'utf8'), codeA)
  const stale = await post(reviewUrl, { ...decision, expectedReviewId: review.id })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.match(stale.json().error, /变化/)
  assert.deepEqual((await app.inject(url)).json().competition.review, review)
  await writeFile(moduleFor('B'), 'export function add(a, b) { return a - b }\n')
  const rerun = { ...acceptanceRequest, expectedRunId: firstRun.id }
  const response = await post(acceptanceUrl, rerun)
  assert.equal(response.statusCode, 200, response.body)
  const verified = response.json<{competition: Competition}>().competition
  const latest = verified.acceptance
  assert.ok(latest)
  assert.notEqual(latest.id, firstRun.id)
  assert.ok(latest.suiteHash)
  assert.equal(latest.suiteHash, firstRun.suiteHash)
  assert.deepEqual(implementation(verified), implementation(record))
  assert.equal(verified.workflow, 'awaiting_review')
  assert.equal(verified.review, undefined)
  assert.deepEqual(verified.history?.map(item => item.id), [latest.id, firstRun.id])
  assert.deepEqual(verified.history?.find(item => item.id === firstRun.id)?.review, review)
  const historyUrl = acceptanceUrl + '/' + firstRun.id
  const history = await app.inject(historyUrl)
  assert.equal(history.statusCode, 200, history.body)
  assert.deepEqual(history.json(), { run: firstRun, review, reviews: [review] })
  assert.equal(latest.lanes.length, 2)
  const a = latest.lanes.find(l => l.slot === 'A')!
  const b = latest.lanes.find(l => l.slot === 'B')!
  assert.equal(a.sourceHash, firstA.sourceHash)
  assert.ok(a.snapshot)
  assert.notEqual(a.snapshot.id, firstA.snapshot.id)
  assert.notEqual(a.snapshot.hash, firstA.snapshot.hash)
  assert.equal(a.candidateId, firstA.candidateId)
  assert.equal(a.executionId, firstA.executionId)
  assert.ok(b.sourceHash)
  assert.notEqual(a.sourceHash, b.sourceHash)
  assert.equal(a.passed, 1)
  assert.equal(b.passed, 0)
  assert.equal(a.results[0].status, 'passed')
  assert.equal(b.results[0].status, 'failed')
  assert.equal((await post(acceptanceUrl, rerun)).statusCode, 409)
  assert.deepEqual((await app.inject(url)).json().competition, verified)
  assert.equal(calls.length, 2)
  assert.equal((await git('status', '--porcelain')).stdout, '')
  const next = await newTask()
  assert.equal((await post(next.url,{confirmWrite:true,expectedHandoffRevision:0})).statusCode,202)
  assert.equal((await post(next.url + '/cancel')).statusCode,200)
  assert.equal((await result(next.url)).status,'cancelled')
  const last = await newTask()
  const unfinished = store.competitions.create(last.task.id)
  unfinished.lanes[0].status='failed'
  unfinished.lanes[0].finishedAt = new Date().toISOString()
  unfinished.lanes[0].error='early failure'
  store.competitions.saveExecution(unfinished.id, unfinished.lanes[0])
  await app.close()
  store.close()
  closed = true
  const restored = new Store(dbPath)
  try {
    assert.deepEqual(restored.competitions.get(task.id), verified)
    const reopened = await createApp({
      store: restored, defaultProjectPath: project, dataDir, agents,
    })
    try {
      assert.deepEqual((await reopened.inject(url)).json().competition, verified)
      assert.deepEqual((await reopened.inject(historyUrl)).json(), history.json())
    } finally { await reopened.close() }
    const recovered = restored.competitions.get(last.task.id)!
    assert.equal(recovered.status,'interrupted')
    assert.equal(recovered.lanes[0].error,'early failure')
    assert.equal(recovered.lanes[1].status,'interrupted')
    assert.equal(calls.length,4)
  } finally { restored.close() }
})
