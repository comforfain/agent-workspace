import {randomUUID} from 'node:crypto'
import type {FastifyInstance} from 'fastify'
import type {ProjectTestReport, ProjectTestState} from '../shared/project-tests.ts'
import {httpError} from './http-input.ts'
import {TestPlanBlocked, type TestPlan, type TestRequest} from './project-test-plan.ts'
import {runProjectTests} from './project-test-runner.ts'
import {projectTestStore, type testReportStore, validTestCounts} from './project-test-store.ts'
import {cleanupFailure, TrialFailure} from './project-trial-docker.ts'

type Route = {Params: {id: string; slot: string}}
type ReadPlan = (request: TestRequest) => Promise<TestPlan>
type State<R> = Omit<ProjectTestState,'report'> & {report?: R}
type Entry<R> = {version: string; state: State<R>}
const outdated = '方案或测试文件有变化，之前的结果不能沿用。请重新打开任务。'
const failed = '没有完成补测，请检查本机 Docker 和项目文件后再试。'
const invalid = () => httpError(400, '请选择要检查的方案，并确认本次补测。')

function parse({id, slot}: Route['Params'], input: unknown, start: boolean) {
  const value = input as Record<string, unknown> | null
  if (!/^[AB]$/.test(slot) || !value || typeof value.snapshotHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(value.snapshotHash) || Object.keys(value).length !== (start ? 3 : 1) ||
      (start && (value.confirm !== true || typeof value.planId !== 'string'))) throw invalid()
  return {id, slot, snapshotHash:value.snapshotHash}
}

// 确认凭证只留在内存，每次启动都要重新核对、消耗一次明确确认。
export function registerProjectTests(app: FastifyInstance, read: ReadPlan,
  {run = runProjectTests, timeout = 180_000, dataDir}: {run?:typeof runProjectTests; timeout?:number; dataDir?:string} = {}) {
  return registerTestRoutes<Record<string,string>, ProjectTestReport>(app, {
    kind:'project-tests', read, timeout, fallback:failed, history:dataDir ? projectTestStore(dataDir) : undefined,
    async evaluate(packet, signal, extra) {
      const {total, failed, skipped, files} = await run(packet, signal)
      const count = Object.keys(packet).filter(name => name.startsWith('tests/test_')).length
      if (files !== count || !validTestCounts({total,failed,skipped,files},extra)) {
        throw new TrialFailure('没能核对实际跑完的测试数量，请重新补测。')
      }
      return {total,failed,skipped,files,checkedAt:new Date().toISOString()}
    }
  })
}

// 两类测试共享防重放、进度恢复和版本核对，执行器、启动凭证和报告相互独立。
export function registerTestRoutes<P,R extends {checkedAt:string}>(app: FastifyInstance, options: {
  kind:'project-tests'|'page-tests'
  read:(input: TestRequest) => Promise<TestPlan<P> | undefined>
  evaluate:(packet:P, signal:AbortSignal, extra:number) => Promise<R>
  timeout:number
  fallback:string
  history?:ReturnType<typeof testReportStore<R>>
}) {
  const {read, timeout, evaluate, history} = options
  const path = '/api/tasks/:id/' + options.kind + '/:slot'
  const entries = new Map<string, Entry<R>>()
  let active: {key:string; controller:AbortController; done:Promise<void>} | undefined
  let closing = false

  async function execute(input: TestRequest, plan: TestPlan<P>, entry: Entry<R>, controller: AbortController) {
    const {signal} = controller
    const limit = setTimeout(() => controller.abort(), timeout)
    const {snapshotHash, extra} = entry.state
    try {
      const key = input.id + '/' + input.slot
      history?.save(key, plan.version)
      const packet = await plan.prepare(signal)
      signal.throwIfAborted()
      const report = await evaluate(packet, signal, extra)
      if ((await read(input))?.version !== plan.version) throw new TestPlanBlocked(outdated)
      signal.throwIfAborted()
      history?.save(key,plan.version,report)
      entry.state = {status:'done', snapshotHash, extra, planId:randomUUID(),report}
    } catch (reason) {
      const message = reason instanceof TrialFailure && reason.message === cleanupFailure ? cleanupFailure :
        signal.aborted ? '补测已停止，没有可用结果。' :
        reason instanceof TestPlanBlocked || reason instanceof TrialFailure ? reason.message : options.fallback
      entry.state = {status:'error', snapshotHash, extra, message, planId:randomUUID()}
    } finally {
      clearTimeout(limit)
      active = undefined
    }
  }

  app.get<Route>(path, async request => {
    const input = parse(request.params, request.query, false)
    const {id, slot, snapshotHash} = input
    const key = id + '/' + slot
    const blocked = (message: string): State<R> => ({status:'blocked', message, extra:0, snapshotHash})
    const running = () => {
      const value = entries.get(key)?.state
      return value?.snapshotHash === snapshotHash ? value : blocked(outdated)
    }
    if (active?.key === key) return running()
    try {
      const plan = await read(input)
      // 并行查询或迟到的 GET 不得盖掉已启动的任务。
      if (active?.key === key) return running()
      if (!plan) {
        entries.delete(key)
        return {status:'none', snapshotHash}
      }
      const previous = entries.get(key)
      if (previous?.version === plan.version && previous.state.snapshotHash === snapshotHash) return previous.state
      const report = history?.load(key, plan.version, plan.extra)
      const state: State<R> = {status:report ? 'done' : 'ready', snapshotHash, extra:plan.extra, planId:randomUUID(),report}
      entries.set(key, {state, version:plan.version})
      return state
    } catch (reason) {
      return blocked(reason instanceof TestPlanBlocked ? reason.message : outdated)
    }
  })

  app.post<Route>(path, async (request, reply) => {
    if (Object.keys(request.query as object).length) throw invalid()
    const input = parse(request.params, request.body, true)
    const key = input.id + '/' + input.slot
    const entry = entries.get(key)
    const check = () => {
      if (closing || active) throw httpError(409, '有补测正在进行或工作台正在关闭，请稍后再试。')
      if (!entry || entry !== entries.get(key) || entry.state.snapshotHash !== input.snapshotHash ||
          !entry.state.planId || entry.state.planId !== (request.body as {planId:string}).planId) {
        throw httpError(409, outdated)
      }
    }
    check()
    const plan = await read(input).catch(() => {throw httpError(409, outdated)})
    check()
    if (!entry || !plan || entry.version !== plan.version) throw httpError(409, outdated)
    const controller = new AbortController()
    const state: State<R> = {status:'running', snapshotHash:input.snapshotHash, extra:plan.extra}
    entry.state = state
    active = {key, controller, done:Promise.resolve()}
    active.done = execute(input, plan, entry, controller)
    return reply.code(202).send(state)
  })
  return {get busy() {return !!active}, async close() {
    closing = true
    const job = active
    job?.controller.abort()
    await job?.done
  }}
}
