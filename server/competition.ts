import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { parseSuite, runAcceptance } from './acceptance.ts'
import { registerAutomatic } from './automatic.ts'
import { registerPair } from './pair.ts'
import { taskOutcomesFor } from './task-outcomes.ts'
import { continuation, registerContinuation } from './continue-result.ts'
import { rechecked } from './local-checks.ts'
import { appliedLink, registerAppliedRepair, verifyAppliedStart } from './applied-repair.ts'
import { inspectWithHistory } from './repair-check.ts'
import { inspectTestInventory } from './test-inventory.ts'
import { projectTestPlan } from './project-test-plan.ts'
import { registerProjectTests } from './project-tests.ts'
import { registerResultCheck } from './result-check.ts'
import { registerResultSummary } from './result-summary.ts'
import { pageTestPlan, registerPageTests } from './page-tests.ts'
import type { LocalReport } from '../shared/local-checks.ts'
import type { AgentBinding } from './agents.ts'
import { cannotRecommend, inProgress, type AutomaticResult } from '../shared/automatic.ts'
import { registerAdvice } from './advice.ts'
import type { VisualCapture } from './visual-capture.ts'
import type { LayoutMeasure } from './layout-analysis.ts'
import { previewVersion, type PreviewResponse } from '../shared/preview.ts'
import { previewFromSnapshot, readPreviewSnapshot } from './preview-source.ts'
import { projectTrialTarget, registerProjectTrial } from './project-trial.ts'
import { projectTrialFiles } from './project-trial-source.ts'
import { registerComponentPreviews } from './component-routes.ts'
import { registerWebVersions } from './web-version-routes.ts'
import { assertCleanCompetitionWorktree, readTarget } from './competition-diff.ts'
import type { Competition, Fusion } from './competition-store.ts'
import { parseWebFusion, prepareWebFusion, type FusionInput } from './web-fusion.ts'
import { recordReview } from './fusion.ts'
import { checkedReceipt } from './merge-git.ts'
import { assertReviewOpen, mergeIdentity, registerMergeRoutes } from './merge-routes.ts'
import { workflowState, type Scheduler } from './scheduler.ts'
import { fusionPrompt } from './fusion-input.ts'
import { httpError, inputString } from './http-input.ts'
import { executionCoordinator, type ExecutionOptions } from './execution-coordinator.ts'
import type { Task } from './task-store.ts'
import { isFreshStart } from './task-routes.ts'
import { checkedWorkspace, desktopPlan, ensureWorktree } from './worktrees.ts'

interface Options extends Omit<ExecutionOptions, 'onError' | 'desktopRoot'> {
  desktopRoot?: string
  scheduler: Scheduler
  visualCapture?: VisualCapture
  measureLayout?: LayoutMeasure
}
type Route = { Params: { id: string } }

function promptFor(task: Task, handoffRevision: number | null) {
  const handoff = task.handoffs.find(h => h.revision === handoffRevision)
  const brief = { title: task.title, goal: task.goal, acceptance: task.acceptance, baseCommit: task.baseCommit,
    handoff: handoff ? { revision: handoff.revision, text: handoff.text } : null }
  return [
    '请在当前独立 Git 工作区实现下方任务，并按验收标准运行适用的本地测试。',
    '只处理当前工作区，保留未提交改动供用户比较。不要切换分支、暂存、提交、合并、推送或读取其他工作区。',
    '如需额外权限或无法完成，请说明具体原因。完成后简述实现和实际验证结果。',
    JSON.stringify(brief),
  ].join('\n')
}

export function registerCompetition(app: FastifyInstance, options: Options) {
  const { store, onChange, scheduler } = options
  const desktopRoot = options.desktopRoot ?? join(options.dataDir, 'worktrees')
  const coordinator = executionCoordinator({ ...options, desktopRoot, onError: error => app.log.error(error) })
  const isAutomating = (taskId: string): boolean => inProgress(automatic.status(taskId))
  const advice = registerAdvice(app, { ...options, desktopRoot, isAutomating,
    visualAllowed: (record, items): boolean => !isAutomating(record.taskId) &&
      !automatic.preview(record, items)?.checks.some(cannotRecommend) })
  const components = registerComponentPreviews(app)
  const webVersions = registerWebVersions(app, {...options, components, desktopRoot, isAutomating, onError: error => app.log.error(error)})
  const automatic = registerAutomatic(app, { ...options, desktopRoot, worktreeRoot: options.desktopRoot,
    fuse, recommendLayout: advice.recommendLayout, optimize: webVersions.optimize,
    implement, execute: coordinator.start, assess: advice.assess, stopImplementation: id => coordinator.get(id)?.stop() })
  const pair = registerPair(app, {...options, desktopRoot, automatic: id => !!automatic.status(id)})
  const results = { ...options, desktopRoot, isAutomating, getPair: pair.get }
  registerResultCheck(app, results)
  const resultSummary = registerResultSummary(app, results)
  const projectTests = registerProjectTests(app, projectTestPlan(results), {dataDir:options.dataDir})
  const pageTests = registerPageTests(app, pageTestPlan(results), options.dataDir)
  registerMergeRoutes(app, results)
  registerContinuation(app, results)
  registerAppliedRepair(app, results)

  function taskFor(id: string) {
    const task = store.tasks.get(id)
    if (!task) throw httpError(404, '找不到协作任务。')
    return task
  }

  // 仅运行用户看到的那份快照。锁内读完字节即释放，容器始终拿不到仓库路径。
  const trials = registerProjectTrial(app, async target => {
    const task = taskFor(target.taskId)
    const project = store.getProject(task.projectId)!.path
    const stale = () => httpError(409, '方案或文件已改变，请重新读取预览后再试。')
    const record = store.competitions.get(task.id)
    if (isAutomating(task.id)) throw stale()
    if (target.mode === 'pair') {
      if (record) throw stale()
      const {source, snapshot} = await pair.preview(task)
      if (!source.projectTrial || source.candidateId !== target.candidateId ||
        source.executionId !== target.executionId || snapshot.hash !== target.snapshotHash) throw stale()
      return projectTrialFiles(project, snapshot)
    }
    const candidate = record?.candidates.find(item => item.id === target.candidateId)
    const execution = candidate?.executions.at(-1)
    if (!record?.finishedAt || !candidate || execution?.status !== 'succeeded' || execution.id !== target.executionId ||
      record.candidates.some(item => !item.executions.at(-1)?.finishedAt)) throw stale()
    const release = scheduler.acquire({taskId: task.id, runId: randomUUID(), kind: 'preview', slots: 0, paths: [project, candidate.path]})
    const current = await readPreviewSnapshot(task, project, options.dataDir, desktopRoot, record, candidate.id).finally(release)
    if (current.snapshot.hash !== target.snapshotHash) throw stale()
    const {source, snapshot} = await previewFromSnapshot(project, current)
    if (!projectTrialTarget(source, task.id, 'competition')) throw stale()
    return projectTrialFiles(project, snapshot)
  })

  app.get<Route>('/api/tasks/:id/competition', async request => {
    const task = taskFor(request.params.id)
    const competition = store.competitions.get(task.id)
    if (competition) {
      if (competition.review?.snapshotHash) {
        competition.merge = await checkedReceipt(store.getProject(task.projectId)!.path, mergeIdentity(competition))
      }
      competition.workflow = workflowState({ task, competition, verifying: scheduler.has(task.id, 'verify') })
    }
    const link = !competition && continuation(options.dataDir, task.id)
    const pairRun = competition ? undefined : pair.display(task.id) ?? undefined
    // 自动协作与执行中的轮询不扫描整个项目。对照只在本机展示，不写入旧报告、不传给模型。
    const inspect = task.status === 'ready' && (!competition || competition.finishedAt) &&
      (!pairRun || pairRun.finishedAt) && !automatic.status(task.id)
    const testInventory = inspect ? await inspectTestInventory(store.getProject(task.projectId)!.path,
      undefined, undefined, task.baseCommit) : undefined
    const canOpenSource = link && pairRun?.followUp && link.target.taskId !== task.id &&
      store.tasks.get(link.target.taskId)?.projectId === task.projectId
    return { competition, pair: pairRun, testInventory,
      appliedRepair: appliedLink(options.dataDir,task)?.repair,
      continuation: link ? {choice: link.choice, snapshotHash: link.target.snapshotHash,
        ...(canOpenSource && {sourceTaskId:link.target.taskId})} : undefined }
  })
  app.get<Route>('/api/tasks/:id/preview', async (request): Promise<PreviewResponse> => {
    if (Object.keys(request.query as object).length) throw httpError(400, '预览只接受任务编号。')
    const task = taskFor(request.params.id)
    const record = store.competitions.get(task.id)
    if (task.status !== 'ready' || !record?.finishedAt || !record.candidates.length ||
        record.candidates.some(c => !c.executions.at(-1)?.finishedAt)) {
      throw httpError(409, '请等各方案执行结束后再预览。')
    }
    const project = store.getProject(task.projectId)!.path
    const release = scheduler.acquire({taskId: task.id, runId: randomUUID(), kind: 'preview', slots: 0,
      paths: record.candidates.map(candidate => candidate.path)})
    try {
      // 只返回绑定到本次执行的页面和交互标识，源码始终留在本地服务内。
      const localReports: LocalReport[] = []
      const priorReports: LocalReport[] = []
      const manual = !record.fusion && !record.acceptance && !automatic.status(task.id)
      const baseline = appliedLink(options.dataDir,task)?.repair.baseline
      const items = await Promise.all(record.candidates.map(async candidate => {
        let snapshotHash: string | undefined
        try {
          const current = await readPreviewSnapshot(task, project, options.dataDir, desktopRoot, record, candidate.id)
          snapshotHash = current.snapshot.hash
          if (manual && candidate.executions.at(-1)?.status === 'succeeded') {
            const latest = await inspectWithHistory(project, current.snapshot, candidate.slot, baseline)
            const original = candidate.executions.length === 2 && !candidate.executions[1].recoveredFrom
              ? store.competitions.originalSnapshot(task.id, candidate.id) : undefined
            const prior = original && await inspectWithHistory(project, original, candidate.slot, baseline)
            if (prior) priorReports.push(prior)
            localReports.push(rechecked(latest, prior))
          }
          const {source, component} = await previewFromSnapshot(project, current)
          if (candidate.executions.at(-1)?.status === 'succeeded') source.projectTrial = projectTrialTarget(source, task.id, 'competition')
          return components.attach(source, component)
        } catch (reason) {
          const expected = reason instanceof Error && (reason as {statusCode?: number}).statusCode === 409
          return { candidateId: candidate.id, executionId: candidate.executions.at(-1)!.id, slot: candidate.slot, snapshotHash,
            error: expected ? reason.message : '无法读取这一版的网页，请检查工作区。' }
        }
      }))
      const version = previewVersion(items)
      const currentWeb = version && record.fusion?.kind === 'web' && record.fusion.status === 'succeeded'
        && record.fusion.version === version ? version : undefined
      return {competitionId: record.id, runId: record.acceptance?.id ?? null, items,
        ...(manual && {localReports: localReports.sort((a,b) => a.slot.localeCompare(b.slot)),
          priorReports: priorReports.sort((a,b) => a.slot.localeCompare(b.slot))}),
        reviews: !record.acceptance && !record.fusion ? advice.reviews(record.id, version) : undefined,
        recommendation: currentWeb ? store.webVersions.recommendation(record.id, currentWeb) : undefined,
        versions: currentWeb ? store.webVersions.get(record.id, currentWeb) : undefined,
        automatic: automatic.preview(record, items)}
    } finally { release() }
  })
  app.get<{ Params: { id: string; candidateId: string } }>('/api/tasks/:id/preview/original/:candidateId', async request => {
    if (Object.keys(request.query as object).length) throw httpError(400, '原版预览只接受任务和方案编号。')
    const task = taskFor(request.params.id)
    const record = store.competitions.get(task.id)
    const candidate = record?.candidates.find(item => item.id === request.params.candidateId)
    if (!candidate || !record?.finishedAt || candidate.kind !== 'implementation' || candidate.executions.length !== 2
        || candidate.executions[1].recoveredFrom) {
      throw httpError(404, '没有可查看的修复前版本。')
    }
    const project = store.getProject(task.projectId)!.path
    const release = scheduler.acquire({taskId: task.id, runId: randomUUID(), kind: 'preview', slots: 0, paths: [project]})
    try {
      // 不读取当前工作区。首版的全部改动来自首次执行的独立快照，其余文件只读冻结提交。
      const snapshot = store.competitions.originalSnapshot(task.id, candidate.id)
      if (!snapshot || snapshot.baseCommit !== task.baseCommit) throw httpError(409, '无法核对修复前的文件版本。')
      const identity = {candidateId: candidate.id, slot: candidate.slot, executionId: candidate.executions[0].id, snapshotHash: snapshot.hash}
      const {source, component} = await previewFromSnapshot(project, {snapshot, identity})
      return { item: components.attach(source, component) }
    } finally { release() }
  })
  app.get<{ Params: { id: string; runId: string } }>('/api/tasks/:id/acceptance/:runId', async request => {
    const record = store.competitions.get(request.params.id)
    if (!record) throw httpError(404, '找不到执行记录。')
    return store.competitions.historyItem(record.id, request.params.runId)
  })
  app.post<Route>('/api/tasks/:id/acceptance', async request => {
    const task = taskFor(request.params.id)
    if (isAutomating(task.id)) throw httpError(409, '请等待自动协作完成。')
    const body = request.body as { competitionId?: unknown; confirmRun?: unknown; suite?: unknown; expectedRunId?: unknown } | null
    if (body?.confirmRun !== true) throw httpError(400, '请明确确认运行独立验收。')
    const record = store.competitions.get(task.id)
    if (task.status !== 'ready' || !record?.finishedAt || record.id !== body.competitionId) {
      throw httpError(409, '请等本任务的并行实现结束后再验收。')
    }
    if (record.fusion?.kind === 'web') throw httpError(409, '网页融合使用本机交互检查，请查看三版预览。')
    const previous = record.acceptance?.id ?? null
    const stale = () => httpError(409, '验收结果已更新，请核对最新记录后再运行。')
    if (previous !== body.expectedRunId) throw stale()
    const suite = parseSuite(body.suite)
    const runId = randomUUID()
    const release = scheduler.acquire({ taskId: task.id, runId, kind: 'verify', slots: 0, paths: record.candidates.map(c => c.path) })
    try {
      onChange()
      const project = store.getProject(task.projectId)!
      await assertReviewOpen(project.path, record)
      store.competitions.checkTarget(task.id, task.baseCommit, await readTarget(project.path))
      const { run, snapshots } = await runAcceptance(task, project.path, options.dataDir, suite, record.candidates, desktopRoot, runId)
      if (coordinator.closed) throw httpError(409, '工作台正在关闭，未写入本次验收。')
      if (!store.competitions.saveAcceptance(record.id, previous, run, snapshots)) throw stale()
      return { competition: store.competitions.get(task.id) }
    } finally { release(); onChange() }
  })
  async function implement(task: Task, assignments: Map<string, AgentBinding>,
    automation?: { signal: AbortSignal; hashes: Map<string, string> }, repair = false, fresh = false) {
    if (task.status !== 'ready' || task.workspaces.length !== 2) throw httpError(409, '请先批准并创建两个工作区。')
    if (continuation(options.dataDir, task.id)) throw httpError(409, '接着改时由 A 修改上一版，B 帮忙检查。请使用双人协作。')
    if (pair.stage(task.id)) throw httpError(409, '此任务已有双人协作记录，请新建任务进行比较。')
    if (store.competitions.get(task.id)) throw httpError(409, '此任务已有并行执行记录，请新建任务进行下一次比较。')
    const applied = appliedLink(options.dataDir,task)
    if (fresh && applied) throw httpError(409, '请打开原任务核对修复要求。')
    const runId = randomUUID()
    const release = scheduler.acquire({ taskId: task.id, runId, kind: 'implement',
      slots: task.workspaces.length, paths: [...task.workspaces.map(workspace => workspace.path),
        ...(repair || applied ? [store.getProject(task.projectId)!.path] : [])] })
    try {
      const project = store.getProject(task.projectId)!
      if (applied) await verifyAppliedStart(results,task,project.path,applied)
      store.competitions.checkTarget(task.id, task.baseCommit, await readTarget(project.path))
      for (const workspace of task.workspaces) {
        const plan = checkedWorkspace(options.dataDir, options.desktopRoot, project.path, task.id, workspace)
        await assertCleanCompetitionWorktree(project.path, plan, task.baseCommit)
      }
      if (coordinator.closed) throw httpError(409, '工作台正在关闭。')
      automation?.signal.throwIfAborted()
      const frozen = taskFor(task.id)
      if ((automation || fresh) && frozen.handoffs.length) throw httpError(409, '任务说明已更新，请重新确认。')
      const shared = frozen.handoffs.filter(h => h.target === 'both').sort((a, b) => b.revision - a.revision)[0]
      const record = store.competitions.create(task.id, assignments, shared?.revision, frozen.workspaces, runId)
      const done = coordinator.start(frozen, project.path, record, promptFor(frozen, record.handoffRevision), release,
        automation?.hashes, automation ? undefined : {repair,baseline:applied?.repair.baseline})
      onChange()
      return { record, done }
    } catch (error) {
      if (!coordinator.get(task.id)) release()
      throw error
    }
  }
  app.post<Route>('/api/tasks/:id/competition', async (request, reply) => {
    const task = taskFor(request.params.id)
    const body = request.body as {
      confirmWrite?: unknown; assignments?: unknown; confirmRepair?: unknown; expectedHandoffRevision?: unknown
    } | null
    if (body?.confirmWrite !== true) {
      throw httpError(400, '请明确批准在两个任务工作区写入文件。')
    }
    if ((body.confirmRepair !== undefined && typeof body.confirmRepair !== 'boolean') ||
        Object.keys(body).some(key => !['confirmWrite', 'assignments', 'confirmRepair', 'expectedHandoffRevision'].includes(key))) {
      throw httpError(400, '并行实现请通过 assignments 指定各路模型。')
    }
    if (inProgress(automatic.status(task.id))) throw httpError(409, '自动协作正在进行。')
    const fresh = isFreshStart(task, body.expectedHandoffRevision)
    const assignments = options.agents.assignments(['A', 'B'], body.assignments)
    const { record } = await implement(task, assignments, undefined, body.confirmRepair === true, fresh)
    return reply.code(202).send({ competition: record })
  })
  app.post<Route>('/api/tasks/:id/competition/cancel', async request => {
    const task = taskFor(request.params.id)
    const current = coordinator.get(task.id)
    if (!current || current.record.fusion) throw httpError(409, '此任务没有正在执行的并行实现。')
    if (inProgress(automatic.status(task.id))) automatic.stop(task.id)
    else current.stop()
    return { competition: store.competitions.get(task.id) }
  })
  app.post<Route>('/api/tasks/:id/fusion', async (request, reply) => {
    const task = taskFor(request.params.id)
    const body = request.body as { confirmWrite?: unknown; expectedRunId?: unknown; competitionId?: unknown; assignment?: unknown } | null
    if (body?.confirmWrite !== true) throw httpError(400, '请先批准创建工作区 C 并启动一次融合。')
    if (Object.keys(body).some(key => !['confirmWrite', 'expectedRunId', 'competitionId', 'keepA', 'keepB', 'assignment'].includes(key))) {
      throw httpError(400, '融合请通过 assignment 指定模型。')
    }
    const keepA = inputString(body, 'keepA', 2000)
    const keepB = inputString(body, 'keepB', 2000)
    const record = store.competitions.get(task.id)
    if (!record?.acceptance || record.id !== body.competitionId || record.acceptance.id !== body.expectedRunId) {
      throw httpError(409, '请先核对最近一次独立验收结果。')
    }
    if (record.fusion) throw httpError(409, '本任务已有方案 C，请查看现有记录。')
    const run = record.acceptance
    const {current} = await startFusion(task, record, options.agents.write(body.assignment), async project => ({
      prompt: await fusionPrompt(task, project, options.dataDir, record, keepA, keepB, desktopRoot),
      origin: {keepA, keepB, baseRunId: run.id, suiteHash: run.suiteHash,
        sourceHashes: {A: run.lanes.find(item => item.slot === 'A')!.sourceHash!, B: run.lanes.find(item => item.slot === 'B')!.sourceHash!}},
    }))
    return reply.code(202).send({competition: current})
  })
  app.post<Route>('/api/tasks/:id/preview/fusion', async (request, reply) => {
    const task = taskFor(request.params.id)
    const body = parseWebFusion(request.body)
    const record = store.competitions.get(task.id)
    if (!record || record.id !== body.competitionId || record.fusion || inProgress(automatic.status(task.id))) {
      throw httpError(409, '任务状态已变化，请重新打开两版预览。')
    }
    const controller = new AbortController()
    const abort = () => controller.abort(httpError(409, '预览连接已断开，已取消启动融合。'))
    reply.raw.once('close', abort)
    try {
      const {current} = await startFusion(task, record, options.agents.write(body.assignment), project => prepareWebFusion(task, project, record, body, {
        dataDir: options.dataDir, desktopRoot, signal: controller.signal,
        reviews: () => advice.reviews(record.id, body.expectedVersion),
        allowed: items => !automatic.preview(record, items)?.checks.some(cannotRecommend),
      }), controller.signal)
      return reply.code(202).send({competition: current})
    } finally { reply.raw.off('close', abort) }
  })
  async function fuse(task: Task, record: Competition, result: AutomaticResult, binding: AgentBinding, signal: AbortSignal) {
    signal.throwIfAborted()
    if (!result.advice || result.advice.runId !== result.version) throw httpError(409, '两版点评与待融合版本不一致。')
    const body = {competitionId: record.id, expectedVersion: result.version, assignment: binding,
      notes: '结合前两版的实际交互和点评，保留各自长处。主要文字清晰易读，避免标题末行落单、操作被挤出首屏。',
      reviews: {code: result.advice}}
    const {done, current} = await startFusion(task, record, binding, project => prepareWebFusion(task, project, record, body, {
      dataDir: options.dataDir, desktopRoot, signal, reviews: () => advice.reviews(record.id, result.version),
      allowed: () => !result.checks.some(cannotRecommend),
    }), signal)
    // 必须等到三版复验落盘、工作区锁释放，才能开始独立推荐。
    await done
    signal.throwIfAborted()
    const latest = store.competitions.get(task.id)
    const fusion = latest?.fusion
    if (latest?.id !== record.id || fusion?.kind !== 'web' || fusion.id !== current.fusion?.id ||
      fusion.status !== 'succeeded' || !fusion.version || fusion.checks?.length !== 3 || fusion.checks.some(cannotRecommend)) {
      throw httpError(409, '方案 C 未完成或未通过三版复验，已停止推荐和优化。')
    }
    return fusion.version
  }
  async function startFusion(task: Task, record: Competition, binding: AgentBinding,
    prepare: (project: string) => Promise<FusionInput>, signal?: AbortSignal) {
    const project = store.getProject(task.projectId)!
    const plan = desktopPlan(desktopRoot, task.id, project.path, 'C')
    const runId = randomUUID()
    const release = scheduler.acquire({ taskId: task.id, runId, kind: 'fusion', slots: 1,
      paths: [project.path, plan.path, ...record.candidates.map(c => c.path)] })
    try {
      await assertReviewOpen(project.path, record)
      store.competitions.checkTarget(task.id, task.baseCommit, await readTarget(project.path))
      const input = await prepare(project.path)
      signal?.throwIfAborted()
      if (coordinator.closed) throw httpError(409, '工作台正在关闭。')
      await ensureWorktree(project.path, task.baseCommit, plan)
      await assertCleanCompetitionWorktree(project.path, plan, task.baseCommit)
      await input.recheck?.(taskFor(task.id), store.competitions.get(task.id))
      store.competitions.checkTarget(task.id, task.baseCommit, await readTarget(project.path))
      signal?.throwIfAborted()
      if (coordinator.closed) throw httpError(409, '工作台正在关闭。')
      const fusion: Fusion = {
        ...plan, id: runId, slot: 'C', status: 'running', ...input.origin,
        ...binding,
        startedAt: new Date().toISOString(), finishedAt: null, nativeSessionId: null,
        summary: '', error: null, files: [], commands: [], usage: null,
      }
      if (!store.competitions.beginFusion(record.id, fusion, input.snapshots)) throw httpError(409, '验收或融合记录已更新，请重新读取。')
      const current = store.competitions.get(task.id)!
      const done = coordinator.start(task, project.path, current, input.prompt, release)
      onChange()
      return {current, done}
    } catch (error) {
      if (!coordinator.get(task.id)) release()
      throw error
    }
  }
  app.post<Route>('/api/tasks/:id/fusion/cancel', async request => {
    const task = taskFor(request.params.id)
    const id = (request.body as { fusionId?: unknown } | null)?.fusionId
    const current = coordinator.get(task.id)
    const fusion = current?.record.fusion
    if (!current || !fusion || fusion.id !== id || fusion.status !== 'running') {
      throw httpError(409, '此任务没有可停止的融合执行。')
    }
    if (isAutomating(task.id)) automatic.stop(task.id)
    else current.stop()
    return { competition: store.competitions.get(task.id) }
  })
  app.post<Route>('/api/tasks/:id/review', async request => {
    const task = taskFor(request.params.id)
    const record = store.competitions.get(task.id)
    if (!record?.acceptance) throw httpError(409, '请先完成独立验收。')
    const project = store.getProject(task.projectId)!
    const release = scheduler.acquire({ taskId: task.id, runId: randomUUID(), kind: 'review', slots: 0,
      paths: [project.path, ...record.candidates.map(c => c.path)] })
    try {
      await assertReviewOpen(project.path, record)
      await recordReview(store.competitions, task, record, project.path, options.dataDir, desktopRoot, request.body)
      onChange()
      return { competition: store.competitions.get(task.id) }
    } finally { release() }
  })
  return {
    status: automatic.status, pairStage: pair.stage, listOutcomes: taskOutcomesFor(results),
    // 这些后台操作在请求返回后仍可运行，部分阶段不持有调度器的工作区锁。
    get busy() { return automatic.busy || trials.busy || projectTests.busy || pageTests.busy },
    async close() {
      await Promise.all([automatic.close(), coordinator.close(), advice.close(), components.close(), webVersions.close(),
        pair.close(), resultSummary.close(), trials.close(), projectTests.close(), pageTests.close()])
    }
  }
}
