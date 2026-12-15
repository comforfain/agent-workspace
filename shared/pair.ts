import type { AgentBinding } from '../server/agents.ts'
import type { CompetitionFile } from '../server/competition-diff.ts'
import type { LocalReport } from './local-checks.ts'
import { isModelDenied } from './model-access.ts'

export interface PairReview {
  verdict: 'pass' | 'changes' | 'uncertain'
  summary: string
  findings: {file: string; problem: string; fix: string}[]
}

export type PairStage = 'writing' | 'reviewing' | 'repairing' | 'rechecking' | 'cancelling'
  | 'passed' | 'attention' | 'failed' | 'cancelled' | 'interrupted'

export const pairStages: Record<PairStage, string> = {
  writing: 'A 正在修改', reviewing: 'B 正在检查', repairing: 'A 正在解决问题', rechecking: 'B 正在检查修好的版本',
  cancelling: '正在停止', passed: 'B 已检查过这版代码', attention: '还有疑问，建议先看看', failed: '这次没能做完',
  cancelled: '已停止', interrupted: '协作中断',
}

export function pairActive(stage?: PairStage) {
  return !!stage && ['writing', 'reviewing', 'repairing', 'rechecking', 'cancelling'].includes(stage)
}

export interface PairRound {
  summary: string
  exitTimedOut?: true
  files: CompetitionFile[]
  snapshotHash: string
  archiveHash?: string
  review?: PairReview
  localReport?: LocalReport
}

export interface PairRun {
  id: string
  taskId: string
  writer: AgentBinding
  reviewer: AgentBinding
  stage: PairStage
  startedAt: string
  finishedAt?: string
  error?: string
  rounds: PairRound[]
  rejectedAttempts?: RejectedAttempt[]
}

export type RejectedAttempt = Pick<PairRun, 'id' | 'writer' | 'reviewer' | 'startedAt'> & {
  error: string
  finishedAt: string
}

// 这里只判断记录。能否重用副本还必须在服务端持锁核对原项目、两个工作目录和执行编号。
export function pairModelRetry(run: PairRun): boolean {
  return run.stage === 'failed' && !!run.finishedAt && run.rounds.length === 0 &&
    run.writer.agentId === 'codex' && !!run.writer.model && isModelDenied(run.error, run.writer.model)
}
