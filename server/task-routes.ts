import { inProgress, type AutomaticStatus } from '../shared/automatic.ts'
import type { PairStage } from '../shared/pair.ts'
import { randomUUID } from 'node:crypto'
import type { Scheduler } from './scheduler.ts'
import { assertReviewOpen } from './merge-routes.ts'
import { readTarget } from './competition-diff.ts'
import type { FastifyInstance } from 'fastify'
import type { Store, Slot } from './store.ts'
import type { Task } from './task-store.ts'
import { httpError, inputString } from './http-input.ts'
import { environmentSetup } from './environment-setup.ts'
import type { EnvironmentProbes } from './project-environment.ts'
import { checkedWorkspace, ensureWorktree, inspectBase, inspectWorktree, preparationPlan } from './worktrees.ts'

type TaskRoute = { Params: { id: string } }
type LaneRoute = { Params: { id: string; slot: string } }

function getTask(store: Store, id: string) {
  const task = store.tasks.get(id)
  if (!task) throw httpError(404, '找不到协作任务。')
  return task
}

function getProject(store: Store, id: string) {
  const project = store.getProject(id)
  if (!project) throw httpError(404, '找不到项目。')
  return project
}

async function gitOperation<T>(work: Promise<T>): Promise<T> {
  try { return await work }
  catch (error) {
    if (error instanceof Error && 'statusCode' in error) throw error
    throw httpError(409, error instanceof Error ? error.message : '无法访问 Git 工作区。')
  }
}

export async function resolveTaskRun(store: Store, sessionId: string, projectPath: string, prompt: string, dataDir?: string, desktopRoot?: string) {
  const binding = store.tasks.findWorkspaceBySession(sessionId)
  if (!binding) return { cwd: projectPath, prompt }
  const { task, workspace } = binding
  if (task.status !== 'ready' || !dataDir) throw httpError(409, '任务工作区尚未准备就绪。')
  const plan = checkedWorkspace(dataDir, desktopRoot, projectPath, task.id, workspace)
  const { head } = await gitOperation(inspectWorktree(projectPath, plan))
  // 只提供当前工作区适用的最近交接。接收人发送消息时，才会将这些上下文交给原生会话。
  const current = getTask(store, task.id)
  const handoff = current.handoffs.filter(h => h.target === workspace.slot || h.target === 'both')
    .reduce<(typeof current.handoffs)[number] | undefined>((last, h) => !last || h.revision > last.revision ? h : last, undefined)
  const context = {
    taskId: task.id, title: task.title, goal: task.goal, acceptance: task.acceptance,
    workspace: workspace.slot, baseCommit: task.baseCommit, head,
    handoff: handoff && { revision: handoff.revision, text: handoff.text, source: handoff.markdownPath }
  }
  return {
    cwd: workspace.path,
    prompt: '以下是本地任务记录，供只读分析时参考。\n' + JSON.stringify(context) + '\n\n用户消息\n' + prompt
  }
}

export async function workspacePlans(dataDir: string, desktopRoot: string | undefined, projectPath: string, taskId: string) {
  return await gitOperation(Promise.all((['A', 'B'] as const).map(async slot => ({
    slot, ...await preparationPlan(dataDir, desktopRoot, projectPath, taskId, slot),
  }))))
}

// 调用者先独占原项目和两个目标目录，自动协作还需预留两个执行名额。
export async function prepareWorkspaces(store: Store, existing: Task, projectPath: string,
  plans: Awaited<ReturnType<typeof workspacePlans>>, stateChanged: () => void, signal?: AbortSignal) {
  let task: Task | undefined
  try {
    task = store.tasks.claim(existing.id)
    stateChanged()
    const target = await gitOperation(readTarget(projectPath))
    store.competitions.checkTarget(task.id, task.baseCommit, target)
    // 同一仓库的 worktree 注册写入共享 Git 元数据，依次完成并按固定身份重试。
    for (const plan of plans) {
      signal?.throwIfAborted()
      await gitOperation(ensureWorktree(projectPath, task.baseCommit, plan))
    }
    signal?.throwIfAborted()
    return store.tasks.finish(task.id, plans)
  } catch (error) {
    if (task) store.tasks.block(task.id, error instanceof Error ? error.message : '创建工作区失败。')
    throw error
  } finally { stateChanged() }
}

export function registerTaskRoutes(app: FastifyInstance, store: Store, dataDir: string, stateChanged: () => void, scheduler: Scheduler,
  desktopRoot?: string, status?: (id: string) => AutomaticStatus | undefined, pairStage?: (id: string) => PairStage | undefined,
  environmentProbes?: EnvironmentProbes) {
  const withStatus = (task: Task) => ({ ...task, automatic: status?.(task.id), pairStage: pairStage?.(task.id) })
  function manual(id: string) {
    if (inProgress(status?.(id))) throw httpError(409, '自动协作正在进行，请先停止或等待完成。')
  }
  const setup = environmentSetup(environmentProbes)
  app.get<TaskRoute>('/api/projects/:id/preparation', async request => {
    const project = getProject(store, request.params.id)
    return setup.prepare(project)
  })
  const shutdown = new AbortController()
  app.addHook('preClose', async () => { shutdown.abort() })
  app.post<TaskRoute>('/api/projects/:id/environment/start-docker', async (request,reply) => {
    const project = getProject(store,request.params.id)
    const disconnected = new AbortController()
    const stop = () => disconnected.abort()
    reply.raw.once('close',stop)
    try {
      return await setup.start(project,request.body,AbortSignal.any([disconnected.signal,shutdown.signal]))
    } finally { reply.raw.off('close',stop) }
  })
  app.post<TaskRoute>('/api/projects/:id/preparation', async request => {
    const project = getProject(store, request.params.id)
    const body = request.body as {confirm?: unknown; token?: unknown} | null
    if (body?.confirm !== true || typeof body.token !== 'string' || !/^[a-f0-9]{64}$/.test(body.token)
      || Object.keys(body).length !== 2) throw httpError(400, '请先核对文件，确认保存这次本地版本。')
    const release = scheduler.acquire({taskId: project.id, runId: randomUUID(), kind:'prepare', paths:[project.path], slots:0})
    try {
      const plan = await setup.prepare(project, body.token)
      stateChanged()
      return plan
    } finally { release() }
  })
  app.get<TaskRoute>('/api/projects/:id/tasks', async request => {
    const project = getProject(store, request.params.id)
    return { tasks: store.tasks.list(project.id).map(withStatus) }
  })
  app.post<TaskRoute>('/api/projects/:id/tasks', async (request, reply) => {
    const project = getProject(store, request.params.id)
    const title = inputString(request.body, 'title', 160)
    const goal = inputString(request.body, 'goal', 12000)
    const acceptance = inputString(request.body, 'acceptance', 8000)
    const base = await gitOperation(inspectBase(project.path))
    const target = await gitOperation(readTarget(project.path))
    if (target.head !== base) throw httpError(409, '目标分支已移动，请重新创建任务。')
    const task = store.tasks.create(project.id, title, goal, acceptance, base, target.branch)
    stateChanged()
    return reply.code(201).send(task)
  })
  app.get<TaskRoute>('/api/tasks/:id', async request => withStatus(getTask(store, request.params.id)))
  app.post<TaskRoute>('/api/tasks/:id/approve', async request => {
    const existing = getTask(store, request.params.id)
    manual(existing.id)
    if (existing.status === 'ready') return existing
    const project = getProject(store, existing.projectId)
    const plans = await workspacePlans(dataDir, desktopRoot, project.path, existing.id)
    const release = scheduler.acquire({ taskId: existing.id, runId: randomUUID(), kind: 'prepare',
      paths: [project.path, ...plans.map(p => p.path)], slots: 0 })
    try { return await prepareWorkspaces(store, existing, project.path, plans, stateChanged) }
    finally { release() }
  })

  async function inspect(id: string, slot: string) {
    if (slot !== 'A' && slot !== 'B') throw httpError(400, '请选择 A 或 B 工作区。')
    const task = getTask(store, id)
    const workspace = task.workspaces.find(item => item.slot === slot)
    if (task.status !== 'ready' || !workspace) throw httpError(409, '请先批准并创建工作区。')
    const project = getProject(store, task.projectId).path
    return gitOperation(inspectWorktree(project, checkedWorkspace(dataDir, desktopRoot, project, task.id, workspace)))
  }
  app.get<LaneRoute>('/api/tasks/:id/workspaces/:slot', request => inspect(request.params.id, request.params.slot))
  app.post<LaneRoute>('/api/tasks/:id/workspaces/:slot/session', async request => {
    const { id, slot } = request.params
    await inspect(id, slot)
    const session = store.workspaceSession(id, slot as Slot)
    stateChanged()
    return session
  })
  app.post<TaskRoute>('/api/tasks/:id/handoffs', async request => {
    const { id } = request.params
    manual(id)
    const target = inputString(request.body, 'target', 4)
    if (target !== 'A' && target !== 'B' && target !== 'both') throw httpError(400, '请选择交接对象。')
    const text = inputString(request.body, 'text', 16000)
    const revision = (request.body as { expectedRevision?: unknown }).expectedRevision
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
      throw httpError(400, '交接版本号无效。')
    }
    const task = getTask(store, id)
    if (scheduler.has(id, 'pair') || pairStage?.(id)) throw httpError(409, '双人协作已锁定本轮需求，请新建任务补充说明。')
    const record = store.competitions.get(id)
    if (record?.review?.snapshotHash) await assertReviewOpen(store.getProject(task.projectId)!.path, record)
    if (scheduler.has(id, 'merge')) throw httpError(409, '正在核查合并或回退，请稍后再修改交接。')
    store.tasks.saveHandoff(id, target, text, revision, dataDir)
    stateChanged()
    return getTask(store, id)
  })
}
