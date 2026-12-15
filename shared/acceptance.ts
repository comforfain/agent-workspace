export interface AcceptanceCase {
  name: string
  args: unknown[]
  expected: unknown
}

export interface AcceptanceSuite {
  modulePath: string
  exportName: string
  cases: AcceptanceCase[]
}

export interface CaseResult {
  status: 'passed' | 'failed' | 'error'
  actual?: string
  error?: string
}

export interface SnapshotManifest {
  id: string
  hash: string
  baseCommit: string
  files: { path: string; status: string; mode: string; hash: string | null; size: number }[]
}

export interface AcceptanceLane {
  slot: string
  candidateId?: string
  executionId?: string
  snapshot?: SnapshotManifest
  sourceHash: string | null
  elapsedMs: number
  passed: number
  error?: string
  results: CaseResult[]
}

export interface AcceptanceRun {
  id: string
  legacy?: boolean
  suite: AcceptanceSuite
  suiteHash: string
  finishedAt: string
  lanes: AcceptanceLane[]
}
