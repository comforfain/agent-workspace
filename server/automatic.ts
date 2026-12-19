import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { cannotRecommend, inProgress, needsRepair, type AutomaticCheck, type AutomaticResult, type AutomaticStatus } from '../shared/automatic.ts'
import { inspectionVersion, type PreviewItem } from '../shared/preview.ts'
import { recoveryCandidate, recoveryFusion } from '../shared/recovery.ts'
import type { Recommendation } from '../shared/visual.ts'
import type { registerAdvice } from './advice.ts'
import { checkText } from './preview-materials.ts'
import { checkComponent } from './automatic-check.ts'
import { repairOnce, type RepairOptions } from './automatic-repair.ts'
import type { AgentBinding } from './agents.ts'
import { readTarget, type CandidateSnapshot } from './competition-diff.ts'
import { mergeReceipt } from './merge-git.ts'
import type { Competition } from './competition-store.ts'
import { ComponentProblem, readComponentSource } from './component-source.ts'
import type { ExecutionOptions } from './execution-coordinator.ts'
import { httpError, inputString } from './http-input.ts'
import { readPreviewSnapshot } from './preview-source.ts'
import { prepareWorkspaces, workspacePlans } from './task-routes.ts'
import { taskKey } from './task-key.ts'
import type { Task } from './task-store.ts'
import { inspectBase } from './worktrees.ts'

type Options = Omit<ExecutionOptions, 'onError'> & RepairOptions & {
  worktreeRoot?: string
  implement: (task: Task, assignments: Map<string, AgentBinding>, automation: {
    signal: AbortSignal; hashes: Map<string, string>
  }) => Promise<{ record: Competition; done: Promise<void> }>
  stopImplementation: (taskId: string) => void
  assess: ReturnType<typeof registerAdvice>['assess']
  fuse: (task: Task, record: Competition, result: AutomaticResult, binding: AgentBinding, signal: AbortSignal) => Promise<string>
  recommendLayout: ReturnType<typeof registerAdvice>['recommendLayout']
  optimize: (taskId: string, competitionId: string, report: Recommendation, binding: AgentBinding, signal: AbortSignal) => Promise<string>
}
type Route = { Params: { id: string } }
type Entry = { status: AutomaticStatus; result?: AutomaticResult }
type Job = { controller: AbortController; done: Promise<void> }

const acceptance = '满足用户描述的主要使用场景。提供 Preview.tsx，默认导出无需参数的 React 函数组件。' +
  '只用 React、相对路径静态导入的本地模块和普通 CSS，展示主要交互及状态变化。' +
  '为电脑浏览器设计，在 1100×720 的首屏展示主要操作，提供清晰的文字、操作反馈和键盘可用的控件。' +
  '预览不依赖网络、计时器、其他第三方库或浏览器 API。不要改动与需求无关的文件。'
const keys = ['confirmWorkspaces', 'confirmWrite', 'confirmCheck', 'confirmAdvice']
const changed = () => httpError(409, '工作区内容已变化，已停止自动比较。请重新读取并核对各版。')

export function registerAutomatic(app: FastifyInstance, options: Options) {
  const { store, scheduler, agents, onChange, dataDir, desktopRoot } = options
  const entries = new Map<string, Entry>()
  const jobs = new Map<string, Job>()
  const status = (id: string) => entries.get(id)?.status
  function set(id: string, next: AutomaticStatus) {
    const entry = entries.get(id)!
    entry.status = {...next, ...(entry.status.pipeline && {pipeline: true}), ...(entry.status.resuming && {resuming: entry.status.resuming})}
    onChange()
  }
  function stop(id: string) {
    const job = jobs.get(id)
    if (!job || job.controller.signal.aborted) return
    set(id, { stage: 'stopping' })
    job.controller.abort(httpError(409, '已停止自动协作。'))
    options.stopImplementation(id)
  }

  async function check(task: Task, project: string, record: Competition, hashes: Map<string, string>, signal: AbortSignal,
    beforeRepair?: AutomaticCheck[]): Promise<AutomaticResult> {
    const release = scheduler.acquire({ taskId: task.id, runId: randomUUID(), kind: 'verify', slots: 0,
      paths: [project, ...record.candidates.map(c => c.path)] })
    try {
      const items = []
      const checks: AutomaticCheck[] = []
      for (const candidate of record.candidates) {
        signal.throwIfAborted()
        const { identity, snapshot } = await readPreviewSnapshot(task, project, dataDir, desktopRoot, record, candidate.id)
        if (hashes.get(identity.executionId) !== snapshot.hash) throw changed()
        items.push(identity)
        const slot = candidate.slot
        const previous = beforeRepair?.find(check => check.slot === slot)
        try {
          const component = await readComponentSource(project, snapshot)
          const report = await checkComponent(component, signal, previous)
          if (previous && hashes.get(candidate.executions[0].id) === snapshot.hash) report.unconfirmed = true
          checks.push({ slot, ...report })
        } catch (error) {
          if (!(error instanceof ComponentProblem)) throw error
          checks.push({ slot, ok: false, detail: error.message, trials: [] })
        }
      }
      const version = inspectionVersion(items)
      if (!version) throw changed()
      return { version, checks, beforeRepair }
    } finally { release() }
  }

  async function run(initial: Task, project: string, plans: Awaited<ReturnType<typeof workspacePlans>>,
    assignments: Map<string, AgentBinding>, release: () => void, controller: AbortController, allowRepair: boolean) {
    const { id } = initial
    const { signal } = controller
    const hashes = new Map<string, string>()
    const task = await prepareWorkspaces(store, initial, project, plans, onChange, signal).finally(release)
    signal.throwIfAborted()
    set(id, { stage: 'implementing' })
    const execution = await options.implement(task, assignments, { signal, hashes })
    // 等两路执行退出并释放工作区，只有此次受权的完整 A/B 才能进入后续步骤。
    await execution.done
    signal.throwIfAborted()
    let record = store.competitions.get(id)
    if (record?.id !== execution.record.id || record.status !== 'succeeded' || record.candidates.length !== 2) {
      throw httpError(409, '有方案未完成，已跳过自动检查和点评。可在下方查看各版执行情况。')
    }
    set(id, { stage: 'checking' })
    let result = await check(task, project, record, hashes, signal)
    signal.throwIfAborted()
    entries.get(id)!.result = result
    const failures = result.checks.filter(needsRepair)
    const repairSlots = allowRepair && failures.length ? failures.map(item => item.slot) : undefined
    if (repairSlots) {
      set(id, { stage: 'repairing', repairSlots })
      await repairOnce(options, task, project, record, failures, assignments, hashes, signal)
      signal.throwIfAborted()
      record = store.competitions.get(id)
      if (record?.id !== execution.record.id || record.status !== 'succeeded' || record.candidates.length !== 2) {
        throw httpError(409, '修复执行未完成，已保留原版快照和工作区。不会再次修复或自动点评。')
      }
      set(id, { stage: 'rechecking', repairSlots })
      result = await check(task, project, record, hashes, signal, failures)
      signal.throwIfAborted()
      entries.get(id)!.result = result
    }
    return finishWeb(task, record, result, assignments.get('B')!, controller, repairSlots)
  }

  async function finishWeb(task: Task, record: Competition, result: AutomaticResult, binding: AgentBinding,
    controller: AbortController, repairSlots?: string[]) {
    const { id } = task
    const { signal } = controller
    signal.throwIfAborted()
    if (result.checks.some(item => !item.ok)) {
      throw httpError(409, '有页面未能正常显示，已跳过 AI 点评。请查看下方的检查结果。')
    }
    if (result.checks.every(cannotRecommend)) {
      throw httpError(409, '两版都有待核对的操作，已跳过 AI 点评。请查看下方的试用结果。')
    }
    set(id, { stage: 'advising', repairSlots })
    const { advice } = await options.assess(id, 'preview', record.id, result.version, controller, result)
    signal.throwIfAborted()
    result.advice = advice
    if (status(id)?.pipeline) {
      if (result.checks.some(cannotRecommend)) {
        throw httpError(409, '有方案未通过交互检查，已保留两版和点评，未继续融合。')
      }
      // 后续写入沿用启动时核对过的 B 配置。三个阶段串行且各执行至多一次。
      set(id, {stage: 'fusing', repairSlots})
      const version = await options.fuse(task, record, result, binding, signal)
      return compareThree(id, record.id, version, binding, controller, repairSlots)
    }
    set(id, { stage: 'complete' })
  }

  // 从已有 C 继续只允许首次三版比较和按需优化，不能回到两版点评或融合。
  async function compareThree(id: string, roundId: string, version: string, binding: AgentBinding,
    controller: AbortController, repairSlots?: string[]) {
    const {signal} = controller
    signal.throwIfAborted()
    set(id, {stage: 'recommending', repairSlots})
    const report = await options.recommendLayout(id, roundId, version, controller)
    signal.throwIfAborted()
    const slot = report.choice
    if (slot !== 'A' && slot !== 'B' && slot !== 'C') {
      set(id, {stage: 'complete', message: '三版没有明确胜出者，已保留原始方案供你试用。'})
      return
    }
    const screens = report.layouts?.[slot]
    if (!screens?.desktop || report.runId !== version || report.size !== 'layout') throw changed()
    if (!screens.desktop.issues.length) {
      set(id, {stage: 'complete', message: '推荐方案 ' + slot + '，电脑首屏未发现明显排版问题，已省去一次优化。'})
      return
    }
    set(id, {stage: 'optimizing', repairSlots})
    const message = await options.optimize(id, roundId, report, binding, signal)
    signal.throwIfAborted()
    set(id, {stage: 'complete', message})
  }

  // 只查已保存的任务。重启后运行阶段可能已丢失，不能据此判断是否完成或重新启动。
  app.get<{ Params: { id: string; requestId: string } }>('/api/projects/:id/automatic-requests/:requestId', async (request, reply) => {
    const project = store.getProject(request.params.id)
    if (!project) throw httpError(404, '找不到项目。')
    const task = store.tasks.get(taskKey('automatic', project.id, request.params.requestId))
    reply.header('Cache-Control', 'no-store')
    return { taskId: task?.projectId === project.id ? task.id : null }
  })

  app.post<Route>('/api/projects/:id/automatic', async (request, reply) => {
    const project = store.getProject(request.params.id)
    if (!project) throw httpError(404, '找不到项目。')
    const body = request.body as Record<string, unknown> | null
    if (!body || !body.assignments || keys.some(key => body[key] !== true) ||
      Object.keys(body).some(key => ![...keys, 'requestId', 'goal', 'assignments', 'confirmRepair', 'confirmPipeline'].includes(key))) {
      throw httpError(400, '请确认创建两个工作区、两次写入、本机预览检查和一次只读点评。')
    }
    if (body.confirmRepair !== undefined && typeof body.confirmRepair !== 'boolean') {
      throw httpError(400, '请明确选择是否允许每个异常方案额外修复一次。')
    }
    if (body.confirmPipeline !== undefined && typeof body.confirmPipeline !== 'boolean') {
      throw httpError(400, '请明确选择是否允许自动融合、三版推荐和按需优化。')
    }
    const goal = inputString(body, 'goal', 10000)
    const id = taskKey('automatic', project.id, body.requestId)
    const found = () => {
      const existing = store.tasks.get(id)
      if (existing && (existing.projectId !== project.id || existing.goal !== goal)) {
        throw httpError(409, '此请求编号已用于其他需求，请重新确认。')
      }
      return existing
    }
    if (found()) return { taskId: id }
    checkText(goal, [project.path, dataDir, desktopRoot])
    const assignments = agents.assignments(['A', 'B'], body.assignments)
    agents.chat(null)
    const base = await inspectBase(project.path)
    const target = await readTarget(project.path)
    if (base !== target.head) throw changed()
    const plans = await workspacePlans(dataDir, options.worktreeRoot, project.path, id)
    // 并发请求可能都通过第一次查询。最后一次检查、名额登记和落盘之间不能让出事件循环。
    if (found()) return { taskId: id }
    const release = scheduler.acquire({ taskId: id, runId: randomUUID(), kind: 'prepare', slots: 2,
      paths: [project.path, ...plans.map(plan => plan.path)] })
    let task
    try {
      const title = Array.from(goal.replace(/\s+/g, ' ')).slice(0, 48).join('')
      task = store.tasks.create(project.id, title, goal, acceptance, base, target.branch, id)
    } catch (error) { release(); throw error }
    const controller = new AbortController()
    launch(id, controller, { stage: 'preparing', ...(body.confirmPipeline && {pipeline: true}) },
      () => run(task, project.path, plans, assignments, release, controller, body.confirmRepair === true))
    return reply.code(202).send({ taskId: id })
  })

  function launch(id: string, controller: AbortController, initial: AutomaticStatus, start: () => Promise<void>) {
    entries.set(id, {status: initial})
    const done = start().catch((error: unknown) => {
      if (status(id)?.stage === 'stopping') {
        set(id, { stage: 'cancelled', message: '已停止自动协作。已生成的文件会保留，后续步骤不会自动重试。' })
        return
      }
      const code = (error as {statusCode?: number})?.statusCode
      const stage = status(id)?.stage
      const message = code === 409 && error instanceof Error ? error.message :
        stage === 'advising' ? '暂时没有获得有效的 AI 建议。你仍可查看本地检查结果并试用两版。'
        : stage === 'recommending' ? '三版推荐未完成。可以直接试用已有方案，未自动重试。'
        : stage === 'optimizing' ? '优化未完成，保留三版推荐和已有文件。'
        : '自动协作未完成，请查看任务详情。未自动重试。'
      set(id, { stage: 'attention', message })
    }).finally(() => {
      jobs.delete(id)
      // 任务与执行由 SQLite 保存。临时点评只保留在当前服务进程，不能恢复为下一次授权。
      if (entries.size > 128) {
        for (const key of entries.keys()) {
          if (!jobs.has(key)) { entries.delete(key); break }
        }
      }
    })
    jobs.set(id, { controller, done })
    onChange()
  }

  // 续跑的起点只取决于持久记录。版本号绑定全部方案，不接受客户端指定跳步。
  app.post<Route>('/api/tasks/:id/automatic/resume', async (request, reply) => {
    const { id } = request.params
    const body = request.body as Record<string, unknown> | null
    if (!body || body.confirmPipeline !== true || keys.some(key => body[key] !== true)
      || Object.keys(body).some(k => ![...keys, 'competitionId', 'version', 'confirmPipeline'].includes(k))) {
      throw httpError(400, '请确认本机复查、剩余的只读比较和独立工作区写入。')
    }
    const version = inputString(body, 'version', 2048)
    const record = store.competitions.get(id)
    const task = store.tasks.get(id)
    const fusion = record && recoveryFusion(record)
    if (jobs.has(id) || !task || task.status !== 'ready' || task.handoffs.length ||
        !record || record.id !== body.competitionId || (!fusion && !recoveryCandidate(record))) {
      throw httpError(409, '该任务无法再次续跑。请刷新查看最新进度。')
    }
    const project = store.getProject(task.projectId)!.path
    checkText(task.goal, [project, dataDir, desktopRoot])
    checkText(task.acceptance, [project, dataDir, desktopRoot])
    const b = record.candidates.find(c => c.slot === 'B')!.executions[0]
    const binding = agents.write({agentId: b.agentId, model: b.model ?? undefined, reasoningEffort: b.reasoningEffort ?? undefined})
    if (binding.model !== b.model || binding.reasoningEffort !== b.reasoningEffort) throw httpError(409, '方案 B 的模型配置已变化。')
    agents.chat(null)
    const controller = new AbortController()
    const release = scheduler.acquire({taskId: id, runId: randomUUID(), kind: 'verify', slots: 0,
      paths: [project, ...record.candidates.map(c => c.path)]})
    launch(id, controller, {stage: 'checking', pipeline: true, resuming: fusion ? 'fusion' : 'pair'}, async () => {
      const {signal} = controller
      let verified: Competition
      const checks: AutomaticCheck[] = []
      const snapshots = new Map<string, CandidateSnapshot>()
      try {
        if (await inspectBase(project) !== task.baseCommit || await mergeReceipt(project, id)) throw changed()
        const identities = []
        for (const candidate of record.candidates) {
          signal.throwIfAborted()
          const current = await readPreviewSnapshot(task, project, dataDir, desktopRoot, record, candidate.id)
          identities.push(current.identity)
          snapshots.set(candidate.slot, current.snapshot)
        }
        if (inspectionVersion(identities) !== version) throw changed()
        for (const [slot, snapshot] of snapshots) {
          signal.throwIfAborted()
          const component = await readComponentSource(project, snapshot)
          if (!component || component.entry !== 'Preview.tsx' || snapshot.files.some(file =>
            !Object.hasOwn(component.modules, file.path) && !Object.hasOwn(component.styles, file.path))) {
            throw httpError(409, '方案 ' + slot + ' 包含预览之外的改动，已停止续跑。')
          }
          const report = {slot, ...await checkComponent(component, signal)}
          if (cannotRecommend(report)) throw httpError(409, '方案 ' + slot + ' 未通过本机交互复查，已停止续跑。')
          checks.push(report)
        }
        // 复查可能耗时，再从各 Git 工作区读取原始字节，避免把中途的改动带入点评。
        for (const candidate of record.candidates) {
          signal.throwIfAborted()
          const current = await readPreviewSnapshot(task, project, dataDir, desktopRoot, record, candidate.id)
          if (current.snapshot.hash !== snapshots.get(candidate.slot)?.hash) throw changed()
        }
        const target = await readTarget(project)
        const latest = store.tasks.get(id)
        if (target.head !== task.baseCommit || target.branch !== record.target?.branch ||
            latest?.status !== 'ready' || latest.handoffs.length || latest.goal !== task.goal ||
            latest.acceptance !== task.acceptance || latest.projectId !== task.projectId || await mergeReceipt(project, id)) throw changed()
        signal.throwIfAborted()
        verified = fusion ? store.competitions.recoverWebFusion(record, snapshots, checks)
          : store.competitions.recoverWebPair(record, snapshots, checks)
      } finally { release() }
      const next = inspectionVersion(verified.candidates.map(c => ({candidateId: c.id,
        executionId: c.executions.at(-1)!.id, snapshotHash: snapshots.get(c.slot)!.hash})))
      if (!next) throw changed()
      if (fusion) {
        if (verified.fusion?.version !== next || verified.fusion.status !== 'succeeded') throw changed()
        return compareThree(id, verified.id, next, binding, controller)
      }
      const result = {version: next, checks}
      entries.get(id)!.result = result
      return finishWeb(task, verified, result, binding, controller)
    })
    return reply.code(202).send({taskId: id})
  })

  app.post<Route>('/api/tasks/:id/automatic/cancel', async request => {
    const { id } = request.params
    if (!inProgress(status(id))) throw httpError(409, '自动协作已结束。')
    stop(id)
    return { ok: true }
  })

  return {
    status,
    stop,
    get busy() { return jobs.size > 0 },
    preview(record: Competition, items: PreviewItem[]) {
      const result = entries.get(record.taskId)?.result
      if (result && !record.acceptance && !record.fusion && result.version === inspectionVersion(items)) return result
    },
    async close() {
      for (const id of jobs.keys()) stop(id)
      await Promise.allSettled([...jobs.values()].map(job => job.done))
    },
  }
}
