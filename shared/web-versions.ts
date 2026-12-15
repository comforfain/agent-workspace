import type { AutomaticCheck } from './automatic.ts'
import type { LayoutReport } from './layout.ts'

export interface WebIteration {
  id: string
  number: number
  baseId: string
  request: string
  status: 'running' | 'verifying' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'cancelling'
  model: string | null
  reasoningEffort: string | null
  error: string | null
  check?: AutomaticCheck
  layout?: LayoutReport
  layoutError?: string
  exitTimedOut?: true
  path: string
  startedAt: string
  finishedAt: string | null
}

export interface WebVersions {
  revision: number
  adopted?: string
  proposed?: string
  iterations: WebIteration[]
}
