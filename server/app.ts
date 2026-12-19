import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { Socket } from 'node:net'
import Fastify from 'fastify'
import send from '@fastify/send'
import { WebSocket, WebSocketServer } from 'ws'
import type { AgentEvent, AgentRegistry } from './agents.ts'
import { startDiscussion } from './chat-discussion.ts'
import type { ProjectFolderPicker } from './project-folder-picker.ts'
import { createProject, projectDirectory, registerEmptyProject } from './project-directories.ts'
import { registerProjectManagement } from './project-management.ts'
import type { ProjectOpener } from './project-location.ts'
import { inProgress } from '../shared/automatic.ts'
import type { EnvironmentProbes } from './project-environment.ts'
import { registerCompetition } from './competition.ts'
import { Scheduler } from './scheduler.ts'
import type { VisualCapture } from './visual-capture.ts'
import type { LayoutMeasure } from './layout-analysis.ts'
import { discussionPrefix, type Slot, type Store } from './store.ts'
import { httpError, inputString } from './http-input.ts'
import { registerTaskRoutes, resolveTaskRun } from './task-routes.ts'

interface AppOptions {
  store: Store
  defaultProjectPath?: string
  pickFolder?: ProjectFolderPicker
  openFolder?: ProjectOpener
  agents: AgentRegistry
  staticRoot?: string
  dataDir?: string
  desktopRoot?: string
  visualCapture?: VisualCapture
  measureLayout?: LayoutMeasure
  environmentProbes?: EnvironmentProbes
}

function localRequest(headers: IncomingHttpHeaders): boolean {
  const host = headers.host ?? ''
  if (!/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i.test(host)) return false
  if (headers['sec-fetch-site'] === 'cross-site') return false
  return headers.origin === undefined || headers.origin === 'http://' + host
}

type SessionRoute = { Params: { id: string } }

export async function createApp(options: AppOptions) {
  const { store, agents, pickFolder } = options
  // 只有启动时明确指定的目录才能成为默认项目，避免把工作台本身当成用户的程序。
  const initialProject = options.defaultProjectPath
    ? store.addProject(await projectDirectory(options.defaultProjectPath))
    : undefined
  const pickerClosing = new AbortController()
  const app = Fastify({ bodyLimit: 128 * 1024, logger: false })
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 2048 })
  const active = new Map<string, { cancel: () => void; settled: Promise<void> }>()
  let closing = false

  // 浏览器的 TCP 预连接还没有发出请求，Node 关闭 HTTP 服务时可能一直等它。
  // 一旦开始处理 HTTP 或 WebSocket，就交给各自的关闭流程，避免打断在途响应。
  const preconnections = new Set<Socket>()
  app.server.on('connection', socket => {
    if (closing) return socket.destroy()
    preconnections.add(socket)
    socket.once('close', () => preconnections.delete(socket))
  })
  app.server.on('request', request => preconnections.delete(request.socket))

  function publish(message: unknown) {
    const data = JSON.stringify(message)
    for (const client of sockets.clients) {
      // 落盘的事件可在重连后补读，慢客户端无需无限占用内存。
      if (client.bufferedAmount > 2 * 1024 * 1024) client.terminate()
      else if (client.readyState === WebSocket.OPEN) client.send(data)
    }
  }
  const stateChanged = () => publish({ type: 'state' })
  const pushEvent = (event: unknown) => publish({ type: 'event', event })
  const getSession = (id: string) => {
    const session = store.getSession(id)
    if (!session) throw httpError(404, '找不到这个会话。')
    return session
  }

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Referrer-Policy', 'no-referrer')
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
    if (!localRequest(request.headers)) throw httpError(403, '仅接受本机同源请求。')
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store')
    if (request.method === 'POST' && request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      throw httpError(415, '请求需要使用 application/json。')
    }
  })
  app.setErrorHandler((error, _request, reply) => {
    const failure = error as Error & { statusCode?: number }
    const status = failure.statusCode ?? 500
    if (status >= 500) app.log.error(failure)
    return reply.code(status).send({ error: status >= 500 ? '本地工作台处理请求失败。' : failure.message })
  })
  app.server.on('upgrade', (request, socket, head) => {
    preconnections.delete(request.socket)
    if (closing || request.url !== '/api/events' || !localRequest(request.headers)) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      client.on('error', () => client.terminate())
      client.on('message', () => client.close(1008, 'read-only stream'))
      client.send(JSON.stringify({ type: 'state' }))
    })
  })

  const scheduler = new Scheduler(2)
  const exitPath = '/api/workspace/exit'
  let pendingActions = 0
  // 选目录、准备项目等操作可能要等用户确认。按处理函数的实际生命周期计数，
  // 不能因为浏览器断开连接就假设写入已结束。只读轮询不影响正常退出。
  app.addHook('onRoute', route => {
    if (route.method !== 'POST' || route.url === exitPath) return
    const handle = route.handler
    route.handler = async function (request, reply) {
      if (closing) throw httpError(409, '工作台正在退出。')
      pendingActions++
      try { return await handle.call(this, request, reply) }
      finally { pendingActions-- }
    }
  })
  const competition = options.dataDir ? registerCompetition(app, {
    store, dataDir: options.dataDir, agents, desktopRoot: options.desktopRoot, scheduler, onChange: stateChanged,
    visualCapture: options.visualCapture, measureLayout: options.measureLayout,
  }) : undefined
  if (options.dataDir) registerTaskRoutes(app, store, options.dataDir, stateChanged, scheduler, options.desktopRoot,
    competition?.status, competition?.pairStage, options.environmentProbes, competition?.listOutcomes)
  // 单人和双人任务全程占用调度器。盘点时不读取可能恢复并回写历史的协作记录。
  const projectList = registerProjectManagement(app, {...options, scheduler, stateChanged,
    active:id => inProgress(competition?.status(id))})
  app.get('/api/state', async () => {
    const paths = store.tasks.sessionPaths()
    const removed = new Set(projectList.removed())
    const all = store.listProjects()
    const projects = all.filter(project => !removed.has(project.id))
    return {
      projects, removedProjects: all.filter(project => removed.has(project.id)), agents: agents.list(),
      defaultProjectPath: projects.find(project=>project.id === initialProject?.id)?.path ?? '',
      canOpenFolder: !!options.openFolder,
      canPickFolder: !!pickFolder, defaultAgentId: agents.defaultAgentId,
      canChooseChatModel: true,
      canDiscuss: true,
      canExitWorkspace: true,
      canStartSolo: !!competition,
      canCheckResult: app.hasRoute({method:'POST', url:'/api/tasks/:id/result-check'}),
      canSummarizeResult: app.hasRoute({method:'POST', url:'/api/tasks/:id/result-summary'}),
      sessions: store.listSessions().map(s => ({ ...s, workspacePath: paths.get(s.id) }))
    }
  })
  app.post(exitPath, async (request, reply) => {
    if (request.headers.origin !== 'http://' + request.headers.host) {
      throw httpError(403, '请从本机工作台退出。')
    }
    const body = request.body as {confirm?:unknown} | null
    if (body?.confirm !== true || Object.keys(body).length !== 1 || Object.keys(request.query as object).length) {
      throw httpError(400, '请先确认退出工作台。')
    }
    if (closing) throw httpError(409, '工作台正在退出。')
    if (request.raw.aborted || reply.raw.destroyed) throw httpError(409, '连接已断开，请重新确认。')
    if (pendingActions || active.size || scheduler.busy || competition?.busy) {
      throw httpError(409, '工作台正在处理其他操作。请等任务完成，或先结束试运行，再退出。')
    }
    // 判空和停止接单之间不能让出执行权。先发回确认，再走与 Ctrl+C 相同的关闭流程。
    closing = true
    scheduler.close()
    // 确认已受理后即使标签页立刻关闭，也不能让服务一直卡在拒绝接单的状态。
    const finish = () => {
      reply.raw.off('finish', finish)
      reply.raw.off('close', finish)
      publish({type:'workspace-exit'})
      setImmediate(() => { void app.close().catch(error => app.log.error(error)) })
    }
    reply.raw.once('finish', finish)
    reply.raw.once('close', finish)
    return {ok:true}
  })
  // 选择框只返回用户确认的文件夹。登记项目仍由单独的“添加”操作完成。
  app.post('/api/projects/pick-folder', async (request, reply) => {
    if (request.headers.origin !== 'http://' + request.headers.host) throw httpError(403, '请在本机工作台选择文件夹。')
    const body = request.body as {confirmPick?: unknown} | null
    if (body?.confirmPick !== true || Object.keys(body).length !== 1) throw httpError(400, '请点击“选择文件夹”。')
    if (!pickFolder) throw httpError(409, '当前无法打开系统窗口，请粘贴文件夹路径。')
    const disconnected = new AbortController()
    const stop = () => disconnected.abort()
    const signal = AbortSignal.any([disconnected.signal, pickerClosing.signal])
    request.raw.once('aborted', stop)
    reply.raw.once('close', stop)
    try {
      if (request.raw.aborted || reply.raw.destroyed) return {path: null}
      const path = await pickFolder(signal)
      if (signal.aborted || path === null) return {path: null}
      return {path: await projectDirectory(path)}
    } finally {
      request.raw.off('aborted', stop)
      reply.raw.off('close', stop)
    }
  })
  // 新建独立于添加已有目录。即使网页先更新，旧服务也不会把新建误当作打开项目。
  app.post('/api/projects/create', async (request, reply) => {
    if (request.headers.origin !== 'http://' + request.headers.host) throw httpError(403, '请在本机工作台创建项目。')
    const project = await createProject(store, scheduler, request.body)
    stateChanged()
    return reply.code(201).send(project)
  })
  app.post('/api/projects/from-empty', async (request, reply) => {
    if (request.headers.origin !== 'http://' + request.headers.host) throw httpError(403, '请在本机工作台创建项目。')
    const path = inputString(request.body, 'path', 8192)
    if (Object.keys(request.body as object).length !== 1) throw httpError(400, '请只提交空文件夹路径。')
    const project = await registerEmptyProject(store, await projectDirectory(path))
    stateChanged()
    return reply.code(201).send(project)
  })
  app.post('/api/projects', async (request, reply) => {
    const project = store.addProject(await projectDirectory(inputString(request.body, 'path', 8192)))
    projectList.setRemoved(project.id,false)
    stateChanged()
    return reply.code(201).send(project)
  })
  app.post('/api/sessions', async (request, reply) => {
    agents.checkChatRequest(request.body)
    const projectId = inputString(request.body, 'projectId', 128)
    const slot = inputString(request.body, 'slot', 1)
    if (slot !== 'A' && slot !== 'B') throw httpError(400, '请选择会话 A 或 B。')
    if (!store.getProject(projectId)) throw httpError(404, '找不到这个项目。')
    const title = (request.body as Record<string, unknown>).title === undefined
      ? agents.defaultName + ' ' + slot
      : inputString(request.body, 'title', 160)
    const session = store.createSession(projectId, slot, title)
    stateChanged()
    return reply.code(201).send(session)
  })
  app.get<SessionRoute>('/api/sessions/:id', async (request) => ({
    session: { ...getSession(request.params.id), workspacePath: store.tasks.findWorkspaceBySession(request.params.id)?.workspace.path },
    events: store.listEvents(request.params.id)
  }))
  app.post<SessionRoute>('/api/sessions/:id/messages', async (request, reply) => {
    const session = getSession(request.params.id)
    const prompt = inputString(request.body, 'text', 32000)
    const {assignment, discussion} = agents.checkChatRequest(request.body, 'message')
    if (discussion && store.tasks.findWorkspaceBySession(session.id)) {
      throw httpError(409, '双人讨论需要从项目会话开始，不能在某个任务副本里启动。')
    }
    const project = store.getProject(session.projectId)!
    if (await projectDirectory(project.path) !== project.path) {
      throw httpError(409, '项目路径已改变，请重新添加项目。')
    }
    const context = await resolveTaskRun(store, session.id, project.path, prompt, options.dataDir, options.desktopRoot)
    // 路径检查期间上一轮可能刚结束，此处读取最新绑定，再原子地启动下一轮。
    const nativeSessionId = getSession(session.id).nativeSessionId
    // 先同时核对两位的账号和模型，再开始任何一次调用。
    const binding = discussion ? {
      A:agents.chat(session.slot === 'A' ? nativeSessionId : null, discussion.A),
      B:agents.chat(session.slot === 'B' ? nativeSessionId : null, discussion.B),
    } : agents.chat(nativeSessionId, assignment)
    const runId = (discussion ? discussionPrefix : '') + randomUUID()
    const release = scheduler.acquire({ taskId: session.id, runId, kind: 'chat', slots: 1, paths: [context.cwd] })
    try {
      pushEvent(store.startRun(session.id, prompt, runId).event)
      stateChanged()
    } catch (error) { release(); throw error }
    let timeout: NodeJS.Timeout | undefined
    let timedOut = false
    const finish = (status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted', reason: string) => {
      clearTimeout(timeout)
      active.delete(session.id)
      release()
      const event = store.finishRun(session.id, runId, status, reason)
      if (event) pushEvent(event)
      stateChanged()
    }
    try {
      const input = {
        mode: 'readOnly' as const, cwd: context.cwd, prompt: context.prompt, nativeSessionId,
        onEvent: ({ kind, text }: AgentEvent, slot?: Slot) => pushEvent(store.appendEvent(session.id, runId, kind, text, slot)),
        onSessionId: (id: string) => { store.setNativeSessionId(session.id, runId, id); stateChanged() }
      }
      const run = 'A' in binding ? startDiscussion(agents, binding, session.slot, input) : agents.start(binding, input)
      timeout = setTimeout(() => { timedOut = true; run.cancel() }, 15 * 60 * 1000)
      timeout.unref()
      const settled = run.done.then((result) => {
        if (closing) finish('interrupted', '工作台关闭，执行已中断。')
        else if (timedOut) finish('failed', '执行已超过 15 分钟并终止。')
        else if (result.cancelled) finish('cancelled', '本轮执行已取消。')
        else if (!result.ok) finish('failed', result.error || agents.defaultName + ' 执行失败。')
        else finish('succeeded', '本轮执行完成。')
      }, (error: Error) => finish('failed', error.message))
      active.set(session.id, { cancel: run.cancel, settled })
    } catch (error) {
      finish('failed', error instanceof Error ? error.message : '启动会话失败。')
    }
    return reply.code(202).send({ runId })
  })
  app.post<SessionRoute>('/api/sessions/:id/cancel', async (request) => {
    const session = getSession(request.params.id)
    const run = active.get(session.id)
    if (!run) throw httpError(409, '当前会话没有正在执行的任务。')
    run.cancel()
    return { ok: true }
  })
  if (options.staticRoot) {
    app.get('/*', async (request, reply) => {
      const path = request.url.split('?')[0]
      const asset = await send(request.raw, path === '/' ? '/index.html' : path, {
        root: options.staticRoot, dotfiles: 'deny', index: false
      })
      // 仅打包后的试用 Worker 可编译随包的 WASM。主页面与候选 iframe 维持原有策略。
      // 304 也会更新浏览器缓存中的策略，否则第二次启动会被主页面的策略阻止。
      if (/^\/assets\/trial-worker-[\w-]+\.js$/.test(path) && [200, 304].includes(asset.statusCode)) {
        reply.header('Content-Security-Policy', "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
      }
      return reply.code(asset.statusCode).headers(asset.headers).send(asset.stream)
    })
  }
  app.addHook('preClose', async () => {
    closing = true
    for (const socket of preconnections) socket.destroy()
    pickerClosing.abort()
    scheduler.close()
    for (const client of sockets.clients) client.terminate()
    sockets.close()
    const runs = [...active.values()]
    for (const run of runs) run.cancel()
    await Promise.allSettled([...runs.map((run) => run.settled), competition?.close()])
  })
  return app
}
