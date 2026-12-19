import {isDeepStrictEqual} from 'node:util'
import type {FastifyInstance} from 'fastify'
import {httpError} from './http-input.ts'
import {checkRound} from './local-checks.ts'
import {appliedLink} from './applied-repair.ts'
import {inspectWithHistory} from './repair-check.ts'
import {continuation} from './continue-result.ts'
import {matchesSource} from '../shared/follow-up.ts'
import {TestPlanBlocked, testSelection, type TestOptions} from './project-test-plan.ts'
import {resultFields, resultTarget} from './result-merge.ts'
import {inspectTestInventory} from './test-inventory.ts'

const fields = [...resultFields, 'slot', 'confirm']
const changed = () => httpError(409, '这版结果已变化或不可用，请重新打开任务再检查。')

export function registerResultCheck(app: FastifyInstance, options: TestOptions) {
  const shutdown = new AbortController()
  app.addHook('preClose', async () => {shutdown.abort()})
  app.post<{Params:{id:string}}>('/api/tasks/:id/result-check', async (request, reply) => {
    const {id} = request.params
    const body = request.body as Record<string, unknown> | null
    if (!body || body.confirm !== true || (body.slot !== 'A' && body.slot !== 'B') ||
      Object.keys(request.query as object).length || Object.keys(body).some(key => !fields.includes(key))) {
      throw httpError(400, '请选择要检查的方案，并确认本次检查。')
    }
    const slot = body.slot
    const target = resultTarget(id, body)
    const client = new AbortController()
    const stop = () => client.abort()
    const signal = AbortSignal.any([client.signal, shutdown.signal])
    request.raw.once('aborted', stop)
    reply.raw.once('close', stop)
    try {
      if (request.raw.aborted || reply.raw.destroyed) stop()
      signal.throwIfAborted()
      const current = testSelection(options, {id, slot, snapshotHash:target.snapshotHash})
      if (!isDeepStrictEqual(target, current.target)) throw changed()
      const {project, candidate, pairReport, task} = current
      const applied = appliedLink(options.dataDir,task)
      const followUp = applied?.repair.baseline ?? current.followUp
      if (applied) {
        if (!candidate && !isDeepStrictEqual(followUp,current.followUp)) throw changed()
      } else if (followUp) {
        const link = continuation(options.dataDir,id)
        if (!link || !matchesSource(followUp,{choice:link.choice,snapshotHash:link.target.snapshotHash})) throw changed()
      }
      return await current.withSnapshot(signal, async snapshot => {
        // 双人协作保存了上一轮的报告。两版对比保留的是修复前的原始快照。
        const original = candidate?.executions.length === 2 && !candidate.executions[1].recoveredFrom
          ? options.store.competitions.originalSnapshot(id, candidate.id) : undefined
        const prior = original ? await inspectWithHistory(project, original, slot, followUp, signal) : pairReport
        const latest = await inspectWithHistory(project, snapshot, slot, followUp, signal, true)
        const testInventory = await inspectTestInventory(project, undefined, undefined, task.baseCommit)
        return {report:checkRound(latest, prior, followUp), testInventory}
      }, {verifyAfter:true})
    } catch (error) {
      if (signal.aborted) throw httpError(409, '检查已停止，请重新检查。')
      if (error instanceof TestPlanBlocked) throw changed()
      throw error
    } finally {
      request.raw.off('aborted', stop)
      reply.raw.off('close', stop)
    }
  })
}
