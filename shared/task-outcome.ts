// 只描述当前任务的历史记录。列表不下发提交号、代码或可用于写入的凭据。
export const taskOutcomes = [
  'merged', 'rolled_back', 'interrupted', 'unavailable',
  'options', 'reviewed', 'deferred', 'partial', 'failed', 'cancelled',
  'web_adopted', 'web_proposed',
] as const
export type TaskOutcome = typeof taskOutcomes[number]
