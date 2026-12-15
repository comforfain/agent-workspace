export type PageTestOutcome = 'pass' | 'fail' | 'unknown'
export type PageTestReport = {
  progress: PageTestOutcome
  staleList: PageTestOutcome
  checkedAt: string
}

export type PageTestState = {
  status: 'none' | 'ready' | 'running' | 'done' | 'blocked' | 'error'
  snapshotHash: string
  planId?: string
  message?: string
  report?: PageTestReport
}
