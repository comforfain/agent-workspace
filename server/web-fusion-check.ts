import { cannotRecommend, type AutomaticCheck } from '../shared/automatic.ts'
import { inspectionVersion } from '../shared/preview.ts'
import { candidatePlan } from './acceptance.ts'
import { checkComponent } from './automatic-check.ts'
import { captureSnapshot, readTarget, type CandidateSnapshot } from './competition-diff.ts'
import type { Competition, Fusion } from './competition-store.ts'
import { ComponentProblem, readComponentSource } from './component-source.ts'
import type { Task } from './task-store.ts'
import { inspectBase } from './worktrees.ts'

export async function checkWebFusion(task: Task, project: string, dataDir: string, desktopRoot: string,
  record: Competition, fusion: Extract<Fusion, { kind: 'web' }>, output: CandidateSnapshot, signal: AbortSignal) {
  const { target, candidates } = record
  if (record.taskId !== task.id || candidates.length !== 3 || !target?.branch || target.head !== task.baseCommit) {
    throw new Error('无法核对网页融合的来源或目标。')
  }
  async function checkTarget() {
    signal.throwIfAborted()
    const current = await readTarget(project)
    if (current.branch !== target?.branch || current.head !== task.baseCommit || await inspectBase(project) !== task.baseCommit) {
      throw new Error('目标分支或 HEAD 已偏离网页融合的基准。')
    }
  }
  await checkTarget()
  const identities = []
  const checks: AutomaticCheck[] = []
  for (const candidate of candidates) {
    signal.throwIfAborted()
    const { slot } = candidate
    const execution = candidate.executions.at(-1)
    if (!execution || (slot !== 'A' && slot !== 'B' && slot !== 'C')
      || (slot === 'C' ? candidate.kind !== 'fusion' || execution.id !== fusion.id
        : !execution.finishedAt || execution.status !== 'succeeded')) {
      throw new Error('无法核对网页融合的执行记录。')
    }
    const plan = candidatePlan(task, project, dataDir, desktopRoot, candidate)
    const snapshot = slot === 'C' ? output : await captureSnapshot(project, plan, task.baseCommit)
    if (slot !== 'C' && snapshot.hash !== fusion.sourceHashes[slot]) {
      throw new Error('方案 ' + slot + ' 的文件在融合期间发生变化，已停止复验。')
    }
    identities.push({ candidateId: candidate.id, executionId: execution.id, snapshotHash: snapshot.hash, plan, slot })
    try {
      const component = await readComponentSource(project, snapshot)
      checks.push({ slot, ...await checkComponent(component, signal) })
    } catch (error) {
      if (!(error instanceof ComponentProblem)) throw error
      checks.push({ slot, ok: false, detail: error.message, trials: [] })
    }
  }
  // 检查运行于独立的快照。若期间外部改写了任一工作树，不能把旧结论绑定到新页面。
  for (const { slot, plan, snapshotHash } of identities) {
    signal.throwIfAborted()
    if ((await captureSnapshot(project, plan, task.baseCommit)).hash !== snapshotHash) {
      throw new Error('方案 ' + slot + ' 的文件在网页复验期间发生变化。')
    }
  }
  await checkTarget()
  const version = inspectionVersion(identities)
  if (!version) throw new Error('无法确认网页复验的版本。')
  const failed = checks.filter(cannotRecommend).map(check => check.slot)
  const error = failed.length ? '方案 ' + failed.join('、') + ' 未通过网页复验，请查看首屏与交互检查详情。' : null
  return { version, checks, error }
}
