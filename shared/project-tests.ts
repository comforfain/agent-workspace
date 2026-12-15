/** 只传递本机统计，不包含用户源码、文件路径或测试日志。 */
export type ProjectTestReport = {
  total: number
  failed: number
  skipped: number
  files: number
  checkedAt: string
}

export type ProjectTestState = {
  status: 'ready' | 'running' | 'done' | 'blocked' | 'error'
  snapshotHash: string
  extra: number
  planId?: string
  message?: string
  report?: ProjectTestReport
}
