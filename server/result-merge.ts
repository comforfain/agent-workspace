import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { MergeOperation } from '../shared/merge.ts'
import { soloWritten, type PairRun } from '../shared/pair.ts'
import { notVerified } from '../shared/local-checks.ts'
import type { ProjectTrialTarget } from '../shared/project-trial.ts'
import { candidatePlan } from './acceptance.ts'
import { baseFiles, captureSnapshot, collectCompetitionDiff, gitObject, snapshotHash, snapshotLimits,
  type CandidateSnapshot, type CompetitionFile } from './competition-diff.ts'
import type { ExecutionOptions } from './execution-coordinator.ts'
import { httpError } from './http-input.ts'
import { checkedReceipt, mergeReceipt, verifyMergeCommit, type MergeIdentity } from './merge-git.ts'
import { readPreviewSnapshot } from './preview-source.ts'
import { excludeProjectPath, sensitiveContents } from './project-scope.ts'
import type { Task } from './task-store.ts'
import { checkPaths } from './verification-store.ts'
import { checkedWorkspace } from './worktrees.ts'

export type ResultOptions = Pick<ExecutionOptions, 'store' | 'dataDir' | 'desktopRoot'> & {
  getPair: (taskId: string) => PairRun | null
  isAutomating: (taskId: string) => boolean
}
export const resultFields = ['taskId', 'candidateId', 'executionId', 'mode', 'snapshotHash']
const stale = () => httpError(409, '这版结果已变化或不可用，请重新打开任务并核对。')
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export function resultTarget(taskId: string, body: unknown): ProjectTrialTarget {
  const value = body as Partial<ProjectTrialTarget> | null
  if (!value || value.taskId !== taskId || (value.mode !== 'competition' && value.mode !== 'pair') ||
      typeof value.candidateId !== 'string' || !uuid.test(value.candidateId) ||
      typeof value.executionId !== 'string' || !uuid.test(value.executionId) ||
      typeof value.snapshotHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.snapshotHash)) {
    throw httpError(400, '请指定当前任务、方案、执行记录和完整版本。')
  }
  return {taskId, mode: value.mode, candidateId: value.candidateId, executionId: value.executionId, snapshotHash: value.snapshotHash}
}

// 仅用于未进入独立验收的结果。用户选择只授权本次预览的内容，不生成验收或模型审查记录。
export function resultSource(options: ResultOptions, task: Task, project: string, target: ProjectTrialTarget, operation: MergeOperation) {
  const {store, dataDir, desktopRoot, getPair, isAutomating} = options
  const {taskId, mode, candidateId, executionId} = target
  const saved = store.competitions.target(taskId)
  if (task.id !== taskId || task.status !== 'ready' || !saved?.branch || saved.head !== task.baseCommit || isAutomating(taskId)) throw stale()
  const record = store.competitions.get(taskId)
  let choice: string, files: CompetitionFile[], evidence: unknown, read: () => Promise<CandidateSnapshot>
  let paths: string[]
  if (mode === 'competition') {
    const candidate = record?.candidates.find(c => c.id === candidateId)
    const execution = candidate?.executions.at(-1)
    if (!record?.finishedAt || record.acceptance || record.review || record.history?.length || getPair(taskId) ||
        !candidate || execution?.status !== 'succeeded' || !execution.finishedAt || execution.id !== executionId ||
        execution.slot !== candidate.slot || record.candidates.some(c => !c.executions.at(-1)?.finishedAt)) throw stale()
    const note = task.handoffs.filter(h => h.target === 'both').sort((a,b) => b.revision - a.revision)[0]
    if (operation === 'merge' && (note?.revision ?? null) !== record.handoffRevision) {
      throw httpError(409, '共同交接已改变，请新建任务后再采用。')
    }
    choice = candidate.slot
    files = execution.files
    paths = record.candidates.map(c => c.path)
    evidence = [record.id, record.handoffRevision, record.candidates.map(c => [c.id, c.executions.at(-1)?.id]), execution.finishedAt]
    read = async () => {
      const {snapshot} = await readPreviewSnapshot(task, project, dataDir, desktopRoot, record, candidateId)
      if (snapshot.hash !== target.snapshotHash) throw stale()
      // 未验收的旧记录没有完整字节摘要，仍需核对当时保留的补丁，避免手改后刷新便可冒充原结果。
      const plan = candidatePlan(task, project, dataDir, desktopRoot, candidate)
      const diff = await collectCompetitionDiff(project, plan, task.baseCommit)
      if (!isDeepStrictEqual(diff, files)) throw stale()
      return snapshot
    }
  } else {
    const run = getPair(taskId)
    const round = run?.rounds.at(-1)
    const workspace = task.workspaces.find(w => w.slot === 'A')
    if (record || !run?.finishedAt || !workspace || run.id !== candidateId || run.id !== executionId ||
        !round || round.snapshotHash !== target.snapshotHash ||
        (round.localReport && (round.localReport.slot !== 'A' || round.localReport.snapshotHash !== round.snapshotHash))) throw stale()
    if (run.mode === 'solo') {
      if (!soloWritten(run)) throw stale()
      evidence = ['solo', run.finishedAt, run.stage, round.archiveHash, round.localReport]
    } else {
      if (!run.reviewer || (run.stage !== 'passed' && run.stage !== 'attention') || !round.review ||
          (run.stage === 'passed') !== (round.review.verdict === 'pass' && !(round.localReport && notVerified(round.localReport)))) throw stale()
      // 旧双人结果的凭据必须保持一致，确保此前的采用记录仍然可以核对和回退。
      evidence = [run.finishedAt, run.stage, run.rounds.length, round.review]
    }
    choice = 'A'
    files = round.files
    paths = task.workspaces.map(w => w.path)
    read = () => captureSnapshot(project, checkedWorkspace(dataDir, desktopRoot, project, taskId, workspace), task.baseCommit)
  }
  if (!files.length || files.length > snapshotLimits.files) throw stale()
  checkPaths(files)
  const manifest = new Map(files.map(file => [file.path, file.status]))
  const identity: MergeIdentity = {taskId, reviewId: 'result:' + mode + ':' + candidateId, runId: executionId, choice,
    branch: saved.branch, baseCommit: task.baseCommit, snapshotHash: target.snapshotHash,
    resultEvidence: digest(JSON.stringify([task.projectId, task.goal, task.acceptance, evidence, files]))}
  async function snapshot(merged?: string) {
    const data = merged ? await committedSnapshot(project, identity, merged, files) : await read()
    if (data.hash !== target.snapshotHash || data.files.length !== files.length ||
        data.files.some(file => manifest.get(file.path) !== file.status)) throw stale()
    if (!merged && data.files.some(f => excludeProjectPath(f.path) || (f.content && sensitiveContents(f.content)))) {
      throw httpError(409, '这版包含私密配置、凭据或项目排除项，无法直接采用。')
    }
    return data
  }
  return {identity, paths, snapshot}
}

// 回退只从 Git 中的已采用提交还原快照。副本可被移走，不依赖服务进程或另存项目文件。
async function committedSnapshot(project: string, identity: MergeIdentity, commit: string, manifest: CompetitionFile[]) {
  const files: CandidateSnapshot['files'] = []
  const entries = await baseFiles(project, commit, manifest.map(file => file.path))
  const deleted = await baseFiles(project, identity.baseCommit, manifest.filter(f => f.status === 'deleted').map(f => f.path))
  let remaining = snapshotLimits.totalBytes
  const sorted = [...manifest].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  for (const {path, status} of sorted) {
    const file = status === 'deleted' ? deleted.get(path) : entries.get(path)
    if (!file || (file.mode !== '100644' && file.mode !== '100755') || status === 'typechanged') throw stale()
    if (status === 'deleted') {
      if (entries.has(path)) throw stale()
      files.push({path, status, mode: file.mode, hash: null, content: null})
    } else {
      if (file.size > Math.min(remaining, snapshotLimits.fileBytes)) throw stale()
      const content = await gitObject(project, ['cat-file', 'blob', file.oid], snapshotLimits.fileBytes)
      remaining -= content.length
      files.push({path, status, mode: file.mode, hash: digest(content), content})
    }
  }
  return {baseCommit: identity.baseCommit, files, hash: snapshotHash(identity.baseCommit, files)}
}

export async function resultStatus(options: ResultOptions, task: Task, project: string) {
  const receipt = await mergeReceipt(project, task.id)
  const commit = receipt?.mergeCommit ?? receipt?.pendingCommit
  if (!receipt || !commit) return {}
  const raw = await gitObject(project, ['cat-file', 'commit', commit], 16 * 1024)
  const line = /^Agent-Workspace: (.+)$/m.exec(raw.toString('utf8'))?.[1]
  if (!line) return {}
  try {
    const metadata = JSON.parse(line) as MergeIdentity
    if (!metadata.reviewId?.startsWith('result:')) return {}
    const [,mode,candidateId] = metadata.reviewId.split(':')
    const target = resultTarget(task.id, {taskId: metadata.taskId, mode, candidateId,
      executionId: metadata.runId, snapshotHash: metadata.snapshotHash})
    const {identity, snapshot} = resultSource(options, task, project, target, 'rollback')
    const verified = await checkedReceipt(project, identity)
    if (!verified?.mergeCommit || verified.mergeCommit !== receipt.mergeCommit || verified.status === 'interrupted') throw stale()
    await verifyMergeCommit(project, identity, verified.mergeCommit, await snapshot(verified.mergeCommit))
    return {receipt: verified, choice: identity.choice, target}
  } catch {
    return {receipt: {...receipt, status: 'interrupted' as const}}
  }
}
