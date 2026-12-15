import type { Advice } from './advice.ts'

export type AutomaticStage = 'preparing' | 'implementing' | 'checking' | 'repairing' | 'rechecking' | 'advising' | 'stopping'
  | 'fusing' | 'recommending' | 'optimizing' | 'complete' | 'attention' | 'cancelled'

export interface AutomaticStatus {
  stage: AutomaticStage
  pipeline?: boolean
  resuming?: 'pair' | 'fusion'
  repairSlots?: string[]
  message?: string
}

export function inProgress(status?: AutomaticStatus) {
  return !!status && !['complete', 'attention', 'cancelled'].includes(status.stage)
}

// 只保留动作种类、同类控件序号和观察结论，页面文字及表单值不进入检查报告。
export interface InteractionTrial {
  kind: 'button' | 'checkbox' | 'radio' | 'text' | 'select'
  ordinal: number
  outcome: 'changed' | 'input-only' | 'unchanged' | 'empty' | 'error' | 'skipped'
}

export interface AutomaticCheck {
  slot: string
  ok: boolean
  detail: string
  trials: InteractionTrial[]
  unconfirmed?: boolean
}

export const interactionFailed = (trial: InteractionTrial) => trial.outcome === 'empty' || trial.outcome === 'error'
export const hasInteractionFailure = (check: AutomaticCheck) => check.trials.some(interactionFailed)
export const needsRepair = (check: AutomaticCheck) => !check.ok || hasInteractionFailure(check)
export const cannotRecommend = (check: AutomaticCheck) => needsRepair(check) || !!check.unconfirmed

// 只有重新读取的页面与本次检查的文件一致，客户端才会收到检查结果和建议。
export interface AutomaticResult {
  version: string
  checks: AutomaticCheck[]
  beforeRepair?: AutomaticCheck[]
  advice?: Advice
}
