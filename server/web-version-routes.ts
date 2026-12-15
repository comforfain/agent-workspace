import { randomUUID } from 'node:crypto'
import { readComponentSource } from './component-source.ts'
import { exportWeb } from './web-export.ts'
import type { FastifyInstance } from 'fastify'
import { inspectionVersion } from '../shared/preview.ts'
import type { WebIteration } from '../shared/web-versions.ts'
import type { Recommendation } from '../shared/visual.ts'
import { needsOutputCheck, type AgentBinding, type AgentHandle } from './agents.ts'
import { readTarget } from './competition-diff.ts'
import type { registerComponentPreviews } from './component-routes.ts'
import type { ExecutionOptions } from './execution-coordinator.ts'
import { httpError, inputString } from './http-input.ts'
import { inspectLayout, layoutReport, LayoutSuggestions, type LayoutMeasure } from './layout-analysis.ts'
import { mergeReceipt } from './merge-git.ts'
import { readPreviewSnapshot } from './preview-source.ts'
import type { Scheduler } from './scheduler.ts'
import { measureLayout } from './visual-capture.ts'
import { improvementInput, pageFromVersion, prepareIteration, verifyIteration } from './web-iteration.ts'
import { inspectBase, iterationPlan, type WorktreePlan } from './worktrees.ts'

type Options = ExecutionOptions & {
  scheduler: Scheduler
  components: ReturnType<typeof registerComponentPreviews>
  measureLayout?: LayoutMeasure
  isAutomating: (taskId: string) => boolean
}
type Route = {Params: {id: string}}
type Job = {id: string; stop: () => void; done: Promise<void>}
const prefix = '/api/tasks/:id/preview/versions'
const stale = () => httpError(409, '网页或采纳版本已变化，请重新读取三版预览。')
const invalid = () => httpError(400, '请核对网页版本和本次操作的确认信息。')

function parseBody(input: unknown, fields: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) throw invalid()
  return input as Record<string, unknown>
}

export function registerWebVersions(app: FastifyInstance, options: Options) {
  const {store, scheduler, agents, components, onChange, desktopRoot, dataDir} = options
  const versions = store.webVersions
  const measure = options.measureLayout ?? measureLayout
  const suggestions = new LayoutSuggestions()
  const shutdown = new AbortController()
  const active = new Map<string, Job>()
  let closed = false

  function context(taskId: string) {
    const task = store.tasks.get(taskId)
    if (!task) throw httpError(404, '找不到协作任务。')
    const record = store.competitions.get(taskId)
    const fusion = record?.fusion
    if (closed || task.status !== 'ready' || !record?.target || record.acceptance || record.review || record.merge ||
      record.target.head !== task.baseCommit || fusion?.kind !== 'web' || fusion.status !== 'succeeded' || !fusion.version) throw stale()
    const project = store.getProject(task.projectId)!.path
    const version = fusion.version
    return {task, record, project, version, state: versions.get(record.id, version)}
  }
  type Context = ReturnType<typeof context>
  const layoutBinding = ({task, record, version, state}: Context) =>
    JSON.stringify([record.id, version, state.revision, state.adopted, task.goal, task.acceptance])

  function mutation(taskId: string, input: unknown, fields: string[]) {
    if (options.isAutomating(taskId)) throw httpError(409, '完整协作进行中，请先停止或等待完成。')
    const body = parseBody(input, ['competitionId', 'expectedVersion', 'revision', ...fields])
    const ctx = context(taskId)
    if (!Number.isSafeInteger(body.revision)) throw invalid()
    if (body.competitionId !== ctx.record.id || body.expectedVersion !== ctx.version || body.revision !== ctx.state.revision ||
      ctx.state.iterations.some(item => !item.finishedAt) || active.has(taskId)) throw stale()
    return {ctx, body}
  }

  async function checkSources({task, project, record, version}: Context) {
    const fresh = await Promise.all(record.candidates.map(c =>
      readPreviewSnapshot(task, project, dataDir, desktopRoot, record, c.id)))
    const target = await readTarget(project)
    if (inspectionVersion(fresh.map(page => page.identity)) !== version || target.branch !== record.target?.branch ||
      target.head !== task.baseCommit || await inspectBase(project) !== task.baseCommit || await mergeReceipt(project, task.id)) throw stale()
    const current = store.tasks.get(task.id)
    if (closed || current?.goal !== task.goal || current.acceptance !== task.acceptance || current.baseCommit !== task.baseCommit ||
      current.projectId !== task.projectId) throw stale()
  }

  // 历史比较和继续修改始终使用冻结快照。磁盘上的独立工作区只作为产物保留。
  function page(ctx: Context, choice: string) {
    const source = ctx.record.candidates.find(c => c.slot === choice)
    const iteration = ctx.state.iterations.find(item => item.id === choice && item.status === 'succeeded')
    if (!source && !iteration) throw stale()
    const snapshot = versions.snapshot(ctx.record.id, ctx.version, choice)
    return pageFromVersion(ctx.project, snapshot, source?.slot ?? '优化 ' + iteration!.number,
      source?.id ?? choice, source?.executions.at(-1)?.id ?? choice)
  }

  app.get<Route>(prefix, async request => ({versions: context(request.params.id).state}))
  app.post<Route>(prefix + '/export', async (request, reply) => {
    const fields = ['baseId', 'format']
    const {ctx, body} = mutation(request.params.id, request.body, fields)
    const {format} = body
    const baseId = inputString(body, 'baseId', 128)
    if (format !== 'html' && format !== 'zip') throw invalid()
    const {task, project, record, version, state} = ctx
    const snapshot = versions.adoptedSnapshot(record.id, version, state.revision, baseId)
    const release = scheduler.acquire({taskId: task.id, runId: randomUUID(), kind: 'review', paths: [project], slots: 0})
    try {
      const component = await readComponentSource(project, snapshot)
      if (!component) throw httpError(409, '已采纳版本没有可导出的网页组件。')
      const data = await exportWeb(component, format, [project, dataDir, desktopRoot,
        ...record.candidates.map(c => c.path), ...state.iterations.map(i => i.path)],
        JSON.stringify([record.id, baseId, snapshot.hash]))
      // 编译期间若选择或轮次改变，不返回较早的文件。导出不读当前试用状态或工作区文件。
      const fresh = mutation(task.id, request.body, fields).ctx
      if (fresh.project !== project || fresh.state.adopted !== baseId ||
        versions.adoptedSnapshot(record.id, version, state.revision, baseId).hash !== snapshot.hash) throw stale()
      return reply.header('Content-Disposition', 'attachment; filename="webpage.' + format + '"')
        .type(format === 'html' ? 'text/html; charset=utf-8' : 'application/zip').send(data)
    } finally { release() }
  })
  app.post<Route>(prefix + '/layout', async (request, reply) => {
    const {ctx, body} = mutation(request.params.id, request.body, ['baseId', 'iterationId'])
    const baseId = inputString(body, 'baseId', 128)
    // 尚未采纳时仅可复查当前推荐版与本次优化的固定组合，不签发新的优化凭证。
    const proposed = !ctx.state.adopted && ctx.state.proposed === baseId
    if (proposed) {
      const latest = ctx.state.iterations.at(-1)
      if (!latest || latest.id !== body.iterationId || latest.baseId !== baseId) throw stale()
    } else if (baseId !== ctx.state.adopted) throw stale()
    const choices = [baseId]
    if (body.iterationId !== undefined) {
      const id = inputString(body, 'iterationId', 128)
      if (!ctx.state.iterations.some(i => i.id === id && i.status === 'succeeded' && i.baseId === baseId)) throw stale()
      choices.push(id)
    }
    const release = scheduler.acquire({taskId: ctx.task.id, runId: randomUUID(), kind: 'review', paths: [ctx.project], slots: 0})
    const controller = new AbortController()
    const disconnect = () => controller.abort()
    reply.raw.once('close', disconnect)
    try {
      const pages = await Promise.all(choices.map(choice => page(ctx, choice)))
      const signal = AbortSignal.any([shutdown.signal, controller.signal])
      const report = await inspectLayout(pages, measure, signal)
      const binding = layoutBinding(ctx)
      if (signal.aborted || binding !== layoutBinding(context(ctx.task.id))) throw stale()
      if (proposed) {
        versions.saveProposalLayout(ctx.record.id, ctx.version, ctx.state.revision, choices[1], report)
        return {report, versions: versions.get(ctx.record.id, ctx.version)}
      }
      return {report: suggestions.prepare(ctx.task.id, binding, report)}
    } finally {
      reply.raw.off('close', disconnect)
      release()
    }
  })
  app.get<{Params: {id: string; iterationId: string}}>(prefix + '/compare/:iterationId', async request => {
    const ctx = context(request.params.id)
    const item = ctx.state.iterations.find(row => row.id === request.params.iterationId && row.status === 'succeeded')
    if (!item) throw stale()
    const pages = await Promise.all([page(ctx, item.baseId), page(ctx, item.id)])
    return {items: pages.map(({source, component}) => components.attach(source, component))}
  })
  app.post<Route>(prefix + '/adopt', async request => {
    const {ctx, body} = mutation(request.params.id, request.body, ['choice'])
    const choice = inputString(body, 'choice', 128)
    const release = scheduler.acquire({taskId: ctx.task.id, runId: randomUUID(), kind: 'review', paths: [ctx.project], slots: 0})
    try {
      versions.snapshot(ctx.record.id, ctx.version, choice)
      await checkSources(ctx)
      const state = versions.adopt(ctx.record.id, ctx.version, ctx.state.revision, choice)
      onChange()
      return {versions: state}
    } finally { release() }
  })

  function start(ctx: Context, plan: WorktreePlan, iteration: WebIteration, binding: AgentBinding,
    input: ReturnType<typeof improvementInput>, roots: string[], release: () => void, automatic: boolean,
    parent?: AbortSignal) {
    const {task, record, project, version} = ctx
    const update = () => {
      const result = versions.update(record.id, version, iteration)
      onChange()
      return result
    }
    const controller = new AbortController()
    const {signal} = controller
    let handle: AgentHandle | undefined
    function stop() {
      if (iteration.finishedAt || signal.aborted || (!closed && iteration.status !== 'running')) return
      controller.abort()
      if (iteration.status === 'running') {
        iteration.status = 'cancelling'
        update()
      }
      handle?.cancel()
    }
    async function execute() {
      try {
        const hash = await prepareIteration(project, task.baseCommit, plan, input.seed, signal)
        await checkSources(ctx)
        signal.throwIfAborted()
        handle = agents.start(binding, {mode: 'write', cwd: plan.path, prompt: input.prompt,
          onSessionId() {}, onEvent() {}, onUsage() {}, onCommand() {}})
        const result = await handle.done
        signal.throwIfAborted()
        if (needsOutputCheck(binding.agentId, result)) iteration.exitTimedOut = true
        else if (!result.ok || result.cancelled) throw httpError(409, '模型未完成本次优化，已保留原版。')
        iteration.status = 'verifying'
        update()
        const snapshot = await verifyIteration(project, task.baseCommit, plan, iteration, hash, roots, signal)
        if (automatic) {
          const previous = await page(ctx, iteration.baseId)
          const next = await pageFromVersion(project, snapshot, '优化 ' + iteration.number, iteration.id, iteration.id)
          try {
            iteration.layout = await inspectLayout([previous, next], measure, signal)
          } catch {
            signal.throwIfAborted()
            // 已通过交互检查的产物仍可手工对照，浏览器失败不能触发第二次生成。
            iteration.layoutError = '首屏排版复查未完成。可以重新检查排版，或直接对照预览。'
          }
        }
        await checkSources(ctx)
        signal.throwIfAborted()
        iteration.finishedAt = new Date().toISOString()
        iteration.status = 'succeeded'
        versions.update(record.id, version, iteration, snapshot)
      } catch (reason) {
        iteration.status = closed ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed'
        iteration.finishedAt = new Date().toISOString()
        iteration.error = closed ? '工作台关闭，本次优化中断。' : signal.aborted ? '已停止优化，保留原版。'
          : reason instanceof Error && (reason as {statusCode?: number}).statusCode === 409
            ? reason.message.slice(0, 500) : '无法完成本次优化，请核对工作区和模型状态。'
        versions.update(record.id, version, iteration)
      } finally {
        parent?.removeEventListener('abort', stop)
        active.delete(task.id)
        release()
        onChange()
      }
    }
    parent?.addEventListener('abort', stop, {once: true})
    const done = execute()
    void done.catch(options.onError)
    active.set(task.id, {id: iteration.id, stop, done})
    onChange()
    return done
  }

  app.post<Route>(prefix + '/improve', async (request, reply) => {
    const {ctx, body} = mutation(request.params.id, request.body,
      ['baseId', 'request', 'layoutFingerprint', 'assignment', 'confirmWrite', 'confirmCheck'])
    if (body.confirmWrite !== true || body.confirmCheck !== true) throw invalid()
    const baseId = inputString(body, 'baseId', 128)
    if (baseId !== ctx.state.adopted) throw stale()
    const automatic = body.layoutFingerprint !== undefined
    if (automatic === (body.request !== undefined)) throw invalid()
    const change = automatic
      ? suggestions.read(ctx.task.id, layoutBinding(ctx), inputString(body, 'layoutFingerprint', 128))
      : inputString(body, 'request', 2000)
    const binding = agents.write(body.assignment)
    const {current} = await launch(ctx, baseId, binding, change, automatic, () => {
      if (request.raw.aborted || reply.raw.destroyed) throw stale()
    })
    return reply.code(202).send({versions: current})
  })

  async function launch(ctx: Context, baseId: string, binding: AgentBinding, change: string, automatic: boolean,
    ensureActive: () => void, parent?: AbortSignal) {
    const {task, project, record, version, state} = ctx
    const id = randomUUID()
    const plan = iterationPlan(desktopRoot, project, id)
    // 优化只写新目录。三版预览仍可重载，便于用户回来查看进度或停止任务。
    const release = scheduler.acquire({taskId: task.id, runId: id, kind: 'improve', slots: 1, paths: [project, plan.path]})
    let started = false
    try {
      const roots = [project, desktopRoot, dataDir, plan.path, ...record.candidates.map(c => c.path)]
      const input = improvementInput(task, await page(ctx, baseId), change, roots, !!parent)
      await checkSources(ctx)
      ensureActive()
      const item: WebIteration = {id, number: state.iterations.length + 1, baseId, request: change,
        path: plan.path, model: binding.model, reasoningEffort: binding.reasoningEffort,
        status: 'running', startedAt: new Date().toISOString(), finishedAt: null, error: null}
      const current = versions.begin(record.id, version, state.revision, item, !!parent)
      const done = start(ctx, plan, item, binding, input, roots, release, automatic, parent)
      started = true
      return {current, done, item}
    } finally { if (!started) release() }
  }

  // 由同一条自动流程从三版推荐直接进入一次优化。浏览器不能传入建议、跳过版本校验或替用户采纳。
  async function optimize(taskId: string, roundId: string, report: Recommendation, binding: AgentBinding, signal: AbortSignal) {
    signal.throwIfAborted()
    const ctx = context(taskId)
    const base = report.choice
    if (ctx.record.id !== roundId || ctx.version !== report.runId || ctx.state.revision !== 0 ||
      !options.isAutomating(taskId) || report.size !== 'layout' || !report.layouts ||
      (base !== 'A' && base !== 'B' && base !== 'C')) throw stale()
    const change = layoutReport(report.layouts[base]).suggestion
    if (!change) throw stale()
    const {item, done} = await launch(ctx, base, binding, change, true, () => signal.throwIfAborted(), signal)
    await done
    signal.throwIfAborted()
    if (item.status !== 'succeeded') throw httpError(409, item.error ?? '排版优化未完成，已保留推荐。')
    const choice = item.layout?.verdict
    if (choice === 'better') return '建议试用优化版，已保留方案 ' + base + ' 供你对照。'
    if (choice === 'keep') return '建议保留方案 ' + base + '，新版出现了新的排版风险。'
    return '建议先试用方案 ' + base + '，优化版还需要对照查看。'
  }
  app.post<Route>(prefix + '/cancel', async request => {
    const body = parseBody(request.body, ['iterationId'])
    const {task, state, record, version} = context(request.params.id)
    const job = active.get(task.id)
    if (!job || job.id !== body.iterationId || state.iterations.at(-1)?.status !== 'running') throw stale()
    job.stop()
    return {versions: versions.get(record.id, version)}
  })
  return {optimize, async close() {
    closed = true
    shutdown.abort()
    const jobs = [...active.values()]
    for (const job of jobs) job.stop()
    await Promise.allSettled(jobs.map(job => job.done))
  }}
}
