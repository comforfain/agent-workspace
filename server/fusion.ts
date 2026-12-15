import { randomUUID } from 'node:crypto'
import { candidatePlan } from './acceptance.ts'
import { captureSnapshot, readTarget } from './competition-diff.ts'
import type { Competition, CompetitionStore, Review } from './competition-store.ts'
import { httpError } from './http-input.ts'
import { passed } from './scheduler.ts'
import type { Task } from './task-store.ts'
import { inspectBase } from './worktrees.ts'

export async function recordReview(
  store: CompetitionStore, task: Task, record: Competition, project: string, dataDir: string, root: string, input: unknown,
) {
  const { acceptance: run, target } = record
  const body = input as { competitionId?: unknown; expectedRunId?: unknown; expectedReviewId?: unknown; choice?: unknown } | null
  if (!run || run.legacy || !target || record.id !== body?.competitionId || run.id !== body.expectedRunId
    || (record.fusion && record.fusion.baseRunId === run.id)) throw httpError(409, '请完成当前候选版本的独立验收后再审查。')
  const previous = record.review?.id ?? null
  if (previous !== (body.expectedReviewId ?? null)) throw httpError(409, '审查意向已更新，请先核对。')
  const choice = body.choice
  if (typeof choice !== 'string') throw httpError(400, '请选择候选方案或暂缓。')
  const review: Review = { id: randomUUID(), runId: run.id, choice, reviewedAt: new Date().toISOString(),
    candidateId: null, snapshotId: null, snapshotHash: null, targetBranch: target.branch, targetHead: target.head }
  if (choice !== 'defer') {
    const candidate = record.candidates?.find(item => item.slot === choice)
    if (!candidate) throw httpError(400, '该任务没有此候选方案。')
    const lane = run.lanes.find(item => item.candidateId === candidate.id && item.executionId === candidate.executions.at(-1)?.id)
    if (!lane?.snapshot || !passed(lane, run.suite.cases.length)) throw httpError(409, '所选方案尚未通过全部用例。')
    const plan = candidatePlan(task, project, dataDir, root, candidate)
    const current = await captureSnapshot(project, plan, task.baseCommit)
    if (!current.files.length || current.hash !== lane.snapshot.hash) {
      throw httpError(409, '候选文件在验收后已变化，请先重新验收。')
    }
    await inspectBase(project)
    store.checkTarget(task.id, task.baseCommit, await readTarget(project))
    review.candidateId = candidate.id
    review.snapshotId = lane.snapshot.id
    review.snapshotHash = current.hash
  }
  if (!store.review(record.id, previous, review)) throw httpError(409, '验收或审查意向已更新，请先核对。')
}
