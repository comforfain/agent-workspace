export interface ProjectTrialTarget {
  taskId: string
  candidateId: string
  executionId: string
  snapshotHash: string
  mode: 'competition' | 'pair'
}

export interface ProjectTrialJob {
  id: string
  status: 'success'
  kind: 'demo'
  created_at: string
  message: string
}

export interface ProjectTrialState {
  id: string
  status: 'starting' | 'running' | 'ready' | 'stopping' | 'stopped' | 'failed'
  jobs: ProjectTrialJob[]
  stats?: {total_candidates: number; cache_hits: number; http_requests: number}
  error?: string
  expiresAt: number
}
