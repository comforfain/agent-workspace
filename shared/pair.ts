import type { AgentBinding } from '../server/agents.ts'
import type { CompetitionFile } from '../server/competition-diff.ts'
import { validLocalReport, type LocalReport } from './local-checks.ts'
import type { FollowUp } from './follow-up.ts'
import { isModelDenied, modelDeniedMessage } from './model-access.ts'

export interface PairReview {
  verdict: 'pass' | 'changes' | 'uncertain'
  summary: string
  findings: {file: string; problem: string; fix: string}[]
}

export type PairStage = 'writing' | 'reviewing' | 'repairing' | 'rechecking' | 'cancelling'
  | 'written' | 'passed' | 'attention' | 'failed' | 'cancelled' | 'interrupted'

export const pairStages: Record<PairStage, string> = {
  writing: 'A 正在修改', reviewing: 'B 正在检查', repairing: 'A 正在解决问题', rechecking: 'B 正在复查修改后的版本',
  written: '单人修改已完成',
  cancelling: '正在停止', passed: 'B 已检查过这版代码', attention: '还有疑问，建议先看看', failed: '这次没能做完',
  cancelled: '已停止', interrupted: '协作中断',
}

export function pairActive(stage?: PairStage) {
  return !!stage && ['writing', 'reviewing', 'repairing', 'rechecking', 'cancelling'].includes(stage)
}

export const pairSaveIssue = '助手已停止，最后的结果暂未保存。请保持工作台运行，检查磁盘空间和工作台数据目录后重试保存。保存时不会重新调用助手。'
export const pairSaveConflict = '工作台无法核对这次任务原来的记录，已暂停保存。最后的结果只在内存里，请保持工作台运行。请检查工作台数据目录，确认原记录可读且已恢复到改动前的内容。'

export interface PairRound {
  summary: string
  exitTimedOut?: true
  files: CompetitionFile[]
  snapshotHash: string
  archiveHash?: string
  review?: PairReview
  localReport?: LocalReport
}

// 只随当前运行的详情返回。检查副本和等待助手回复是不同的步骤。
export type PairActivity = {
  runId: string
  stage: PairStage
  step: 'baseline' | 'writer' | 'local' | 'review' | 'verify'
  updatedAt: string
  count: number
  action?: string
  replied?: boolean
}

export interface PairRun {
  id: string
  taskId: string
  /** 原有双人记录不带 mode。单人必须明确标记，绝不能用缺少审查结果来推断。 */
  mode?: 'solo'
  writer: AgentBinding
  reviewer: AgentBinding | null
  stage: PairStage
  startedAt: string
  finishedAt?: string
  error?: string
  rounds: PairRound[]
  /** 仅在最终结果仍待落盘时返回，不能当作可继续执行的中断记录。 */
  savePending?: true
  /** 待保存时无法核对原记录，恢复前不能覆盖磁盘内容。 */
  saveConflict?: true
  activity?: PairActivity
  followUp?: FollowUp
  seedHash?: string
  rejectedAttempts?: RejectedAttempt[]
  reviewAttempts?: ReviewAttempt[]
  writerAttempts?: WriterAttempt[]
}

export type WriterDraft = {runId: string; snapshotHash: string; files: CompetitionFile[]}

export type WriterAttempt = Omit<ReviewAttempt, 'reviewer'> & Pick<PairRun, 'writer' | 'reviewer'> & {
  snapshotHash: string
  fileCount: number
  archiveHash?: string
}

export type ReviewAttempt = {
  id: string
  reviewer: AgentBinding
  stage: 'failed' | 'cancelled' | 'interrupted'
  error?: string
  startedAt: string
  finishedAt: string
}

export function pairAttempt(run: Pick<PairRun, 'rejectedAttempts' | 'reviewAttempts' | 'writerAttempts'>) {
  return (run.rejectedAttempts?.length ?? 0) + (run.reviewAttempts?.length ?? 0) + (run.writerAttempts?.length ?? 0)
}

type StoppedRun = PairRun & Pick<ReviewAttempt, 'stage' | 'finishedAt'>
function stopped(run: PairRun): run is StoppedRun {
  return !run.savePending && !!run.id && !!run.taskId && !!run.finishedAt && Number.isFinite(Date.parse(run.finishedAt)) &&
    Number.isFinite(Date.parse(run.startedAt)) && ['failed','cancelled','interrupted'].includes(run.stage)
}

function savedRound(round: PairRound) {
  return !!round.files?.length && /^[a-f0-9]{64}$/.test(round.snapshotHash) &&
    /^[a-f0-9]{64}$/.test(round.archiveHash ?? '') && !!round.localReport &&
    validLocalReport(round.localReport, 'A', round.snapshotHash)
}

// A 首次写入或按首轮意见修复时才允许接着写。只差 B 的意见时不能重新启动 A。
export function canResumeWriter(run: PairRun): run is StoppedRun {
  if (!stopped(run) || !run.writer || run.reviewAttempts?.length || pairModelRetry(run)) return false
  if (run.mode === 'solo') return run.reviewer === null && run.rounds.length === 0
  if (run.mode !== undefined || !run.reviewer) return false
  if (!run.rounds.length) return true
  const [first] = run.rounds
  if (run.rounds.length !== 1 || !savedRound(first) || !first.review) return false
  return (first.review.verdict === 'changes' && !!first.review.findings?.length) ||
    first.localReport!.checks.some(check => check.status === 'fail' && !!check.fix && !!check.file)
}

// 仅最后一轮缺少检查意见时，才可以复用 A 交出的文件。修复中断不能退回首轮另签一份结论。
export function canResumeReview(run: PairRun): run is PairRun & ReviewAttempt {
  if (!stopped(run) || run.mode !== undefined || !run.reviewer) return false
  const round = run.rounds.at(-1)
  if (!round || run.rounds.length > 2 || round.review !== undefined || !savedRound(round)) return false
  return run.rounds.length === 1 || (!!run.rounds[0].review && run.rounds[0].snapshotHash !== round.snapshotHash)
}

export function blockedPairModels(run: PairRun): AgentBinding[] {
  const denied = (agent: AgentBinding | null, error?: string) => agent?.agentId === 'codex' && agent.model &&
    (isModelDenied(error, agent.model) || error === modelDeniedMessage(agent.model)) ? [agent] : []
  const prior = [...(run.rejectedAttempts ?? []).map(item => item.writer),
    ...(run.writerAttempts ?? []).flatMap(item => item.stage === 'failed' ? denied(item.writer, item.error) : []),
    ...(run.reviewAttempts ?? []).flatMap(item => item.stage === 'failed' ? denied(item.reviewer, item.error) : [])]
  if (run.stage !== 'failed') return prior
  const last = run.rounds.at(-1)
  return prior.concat(denied(last && !last.review ? run.reviewer : run.writer, run.error))
}

export type RejectedAttempt = Pick<PairRun, 'id' | 'writer' | 'reviewer' | 'startedAt'> & {
  error: string
  finishedAt: string
}

// 这里只判断记录。能否重用副本还必须在服务端持锁核对原项目、两个工作目录和执行编号。
export function pairModelRetry(run: PairRun): boolean {
  return run.stage === 'failed' && !!run.finishedAt && run.rounds.length === 0 && !run.writerAttempts?.length &&
    run.writer.agentId === 'codex' && !!run.writer.model && isModelDenied(run.error, run.writer.model)
}

// 单人完成只表示交付了本轮改动。它没有独立审查，也不能借用双人审查通过的标记。
export function soloWritten(run: PairRun) {
  const round = run.rounds[0]
  return run.mode === 'solo' && run.reviewer === null && run.stage === 'written' && !!run.finishedAt &&
    run.rounds.length === 1 && !round.review && !!round.archiveHash && !!round.snapshotHash && !!round.files.length &&
    round.localReport?.slot === 'A' && round.localReport.snapshotHash === round.snapshotHash
}
