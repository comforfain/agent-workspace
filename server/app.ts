import { realpath, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { IncomingHttpHeaders } from 'node:http'
import Fastify from 'fastify'
import send from '@fastify/send'
import { WebSocket, WebSocketServer } from 'ws'
import type { AgentRegistry } from './agents.ts'
import type { EnvironmentProbes } from './project-environment.ts'
import { registerCompetition } from './competition.ts'
import { Scheduler } from './scheduler.ts'
import type { VisualCapture } from './visual-capture.ts'
import type { LayoutMeasure } from './layout-analysis.ts'
import type { Store } from './store.ts'
import { httpError, inputString } from './http-input.ts'
import { registerTaskRoutes, resolveTaskRun } from './task-routes.ts'

interface AppOptions {
  store: Store
  defaultProjectPath: string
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

async function projectDirectory(value: string) {
  if (!isAbsolute(value)) throw httpError(400, '请提供项目目录的绝对路径。')
  try {
    const path = await realpath(value)
    if ((await stat(path)).isDirectory()) return path
  } catch { /* 缺失、权限不足均不能作为工作目录。 */ }
  throw httpError(400, '无法访问这个项目目录，请检查路径。')
}

type SessionRoute = { Params: { id: string } }

export async function createApp(options: AppOptions) {
  const { store, defaultProjectPath, agents } = options
  store.addProject(await projectDirectory(defaultProjectPath))
  const app = Fastify({ bodyLimit: 128 * 1024, logger: false })
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 2048 })
  const active = new Map<string, { cancel: () => void; settled: Promise<void> }>()
  let closing = false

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
  const competition = options.dataDir ? registerCompetition(app, {
    store, dataDir: options.dataDir, agents, desktopRoot: options.desktopRoot, scheduler, onChange: stateChanged,
    visualCapture: options.visualCapture, measureLayout: options.measureLayout,
  }) : undefined
  if (options.dataDir) registerTaskRoutes(app, store, options.dataDir, stateChanged, scheduler, options.desktopRoot,
    competition?.status, competition?.pairStage, options.environmentProbes)
  app.get('/api/state', async () => {
    const paths = store.tasks.sessionPaths()
    return {
      projects: store.listProjects(), agents: agents.list(), defaultProjectPath, defaultAgentId: agents.defaultAgentId,
      sessions: store.listSessions().map(s => ({ ...s, workspacePath: paths.get(s.id) }))
    }
  })
  app.post('/api/projects', async (request, reply) => {
    const project = store.addProject(await projectDirectory(inputString(request.body, 'path', 8192)))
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
    agents.checkChatRequest(request.body)
    const project = store.getProject(session.projectId)!
    if (await projectDirectory(project.path) !== project.path) {
      throw httpError(409, '项目路径已改变，请重新添加项目。')
    }
    const context = await resolveTaskRun(store, session.id, project.path, prompt, options.dataDir, options.desktopRoot)
    // 路径检查期间上一轮可能刚结束，此处读取最新绑定，再原子地启动下一轮。
    const nativeSessionId = getSession(session.id).nativeSessionId
    const binding = agents.chat(nativeSessionId)
    const runId = randomUUID()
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
      const run = agents.start(binding, {
        mode: 'readOnly', cwd: context.cwd, prompt: context.prompt, nativeSessionId,
        onEvent: ({ kind, text }) => pushEvent(store.appendEvent(session.id, runId, kind, text)),
        onSessionId: (id) => { store.setNativeSessionId(session.id, runId, id); stateChanged() }
      })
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
    scheduler.close()
    for (const client of sockets.clients) client.terminate()
    sockets.close()
    const runs = [...active.values()]
    for (const run of runs) run.cancel()
    await Promise.allSettled([...runs.map((run) => run.settled), competition?.close()])
  })
  return app
}
