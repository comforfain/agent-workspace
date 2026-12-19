import {randomUUID} from 'node:crypto'
import type {FastifyInstance} from 'fastify'
import type {ProjectTrialState, ProjectTrialTarget} from '../shared/project-trial.ts'
import type {PreviewSource} from '../shared/preview.ts'
import {httpError, inputString} from './http-input.ts'
import {cleanupFailure, dockerTrial, TrialFailure, type TrialRunner} from './project-trial-docker.ts'
import {isProjectTrialEntry} from './project-trial-source.ts'

type Route = {Params: {id: string}}
type Prepare = (target: ProjectTrialTarget) => Promise<Record<string,string>>
type Session = {
  state: ProjectTrialState
  controller: AbortController
  done: Promise<void>
  run?: () => void
}
const conflict = (message: string) => httpError(409, message)
const failure = '项目试运行未完成，请重新核对副本和 Docker 状态。'
const invalid = () => new TrialFailure('项目返回的演示结果与本次运行不符，已停止试运行。')

export function projectTrialTarget(source: PreviewSource, taskId: string, mode: ProjectTrialTarget['mode']) {
  if (!isProjectTrialEntry(source.entry) || !source.html.includes('/api/jobs')) return
  const {candidateId, executionId, snapshotHash} = source
  return {taskId, mode, candidateId, executionId, snapshotHash}
}

// 任务身份、当前执行与内容摘要缺一不可。前端不能自行提供文件、工作目录或运行命令。
export function trialTarget(body: unknown, taskId: string): ProjectTrialTarget {
  const input = body as Record<string, unknown> | null
  if (!input || input.confirmTrial !== true || input.taskId !== taskId ||
    (input.mode !== 'pair' && input.mode !== 'competition') ||
    Object.keys(input).some(k => !['taskId','mode','candidateId','executionId','snapshotHash','confirmTrial'].includes(k))) {
    throw httpError(400, '请核对当前方案并确认在本机运行。')
  }
  const snapshotHash = inputString(body, 'snapshotHash', 64)
  if (!/^[0-9a-f]{64}$/.test(snapshotHash)) throw httpError(400, '试运行需要完整的版本标识。')
  return {taskId, mode: input.mode, candidateId: inputString(body,'candidateId',128),
    executionId: inputString(body,'executionId',128), snapshotHash}
}

export function trialResult(value: unknown, prior: ProjectTrialState['jobs']) {
  const data = value as {jobs?: ProjectTrialState['jobs']; stats?: ProjectTrialState['stats']}
  if (!Array.isArray(data?.jobs) || data.jobs.length !== prior.length + 1 || data.jobs.length > 3 || !data.stats) throw invalid()
  const {total_candidates, cache_hits, http_requests} = data.stats
  if (![total_candidates, cache_hits].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000) ||
    http_requests !== 0 || cache_hits > total_candidates) throw invalid()
  const ids = new Set<string>()
  const jobs = data.jobs.map((job, index) => {
    if (!job || job.status !== 'success' || job.kind !== 'demo' || typeof job.id !== 'string' ||
      !/^[0-9a-f]{32}$/.test(job.id) || ids.has(job.id) || (index && prior[index - 1].id !== job.id) ||
      typeof job.message !== 'string' || job.message.length > 240 || typeof job.created_at !== 'string' ||
      job.created_at.length > 48 || !Number.isFinite(Date.parse(job.created_at))) throw invalid()
    ids.add(job.id)
    const {id, status, kind, created_at, message} = job
    return {id, status, kind, created_at, message}
  })
  return {jobs, stats: {total_candidates, cache_hits, http_requests}}
}

export function registerProjectTrial(app: FastifyInstance, prepare: Prepare, runner: TrialRunner = dockerTrial) {
  const sessions = new Map<string, Session>()
  let active: Session | undefined
  let closing = false

  function find(id: string) {
    const session = sessions.get(id)
    if (!session) throw httpError(404, '试运行已结束，请重新打开。')
    return session
  }
  function stop(session: Session) {
    if (session !== active) return
    session.state.status = 'stopping'
    session.controller.abort()
  }
  async function execute(session: Session, target: ProjectTrialTarget) {
    const {state, controller} = session
    let error: string | undefined
    function expire(reason: string) {
      if (controller.signal.aborted) return
      error = reason
      stop(session)
    }
    const limit = setTimeout(() => expire('已到 5 分钟试运行上限，请重新开始。'), 300000)
    let timer = setTimeout(() => expire('启动超时，请检查本机 Docker 服务。'), 45000)
    try {
      const files = await prepare(target)
      controller.signal.throwIfAborted()
      await runner(files, controller.signal, {
        ready(send) {
          if (controller.signal.aborted) return
          if (state.status !== 'starting') throw invalid()
          session.run = () => {
            state.status = 'running'
            clearTimeout(timer)
            timer = setTimeout(() => expire('合成演示运行超时。'), 50000)
            send()
          }
          session.run()
        },
        result(data) {
          if (controller.signal.aborted) return
          if (state.status !== 'running') throw invalid()
          const result = trialResult(data, state.jobs)
          clearTimeout(timer)
          Object.assign(state, result, {status:'ready'})
        },
      })
      if (!controller.signal.aborted) error = failure
    } catch (reason) {
      if (reason instanceof TrialFailure && reason.message === cleanupFailure) error = cleanupFailure
      else if (!controller.signal.aborted) {
        error = reason instanceof TrialFailure || (reason instanceof Error && (reason as {statusCode?: number}).statusCode === 409)
          ? reason.message.slice(0, 240) : failure
      }
    } finally {
      clearTimeout(limit)
      clearTimeout(timer)
      state.status = error ? 'failed' : 'stopped'
      state.error = error
      state.jobs = []
      delete state.stats
      delete session.run
      active = undefined
      setTimeout(() => sessions.delete(state.id), 60000).unref()
    }
  }
  app.post<Route>('/api/tasks/:id/project-trial', async (request, reply) => {
    const target = trialTarget(request.body, request.params.id)
    if (closing || active) throw conflict('已有项目在试运行，请先停止或等待它结束。')
    const state: ProjectTrialState = {id: randomUUID(), status:'starting', jobs:[], expiresAt: Date.now() + 300000}
    const session: Session = {state, controller: new AbortController(), done: Promise.resolve()}
    active = session
    sessions.set(state.id, session)
    // 先返回取消凭据。准备快照或启动进程期间的关闭同样会阻止后续演示。
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) stop(session) })
    session.done = execute(session, target)
    return reply.code(202).send(state)
  })
  app.get<Route>('/api/project-trial/:id', async request => find(request.params.id).state)
  app.post<Route>('/api/project-trial/:id/demo', async request => {
    const session = find(request.params.id)
    if (session.state.status !== 'ready' || !session.run || session.state.jobs.length >= 3) {
      throw conflict('请等待演示完成，每次试运行最多生成三条任务。')
    }
    session.run()
    return session.state
  })
  app.post<Route>('/api/project-trial/:id/stop', async request => {
    const session = find(request.params.id)
    stop(session)
    await session.done
    return session.state
  })
  return {get busy() {return !!active}, async close() {
    closing = true
    if (active) {
      const session = active
      stop(session)
      await session.done
    }
  }}
}
