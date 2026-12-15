export type MergeOperation = 'merge' | 'rollback'
export interface MergeReceipt {
  status: 'merged' | 'rolled_back' | 'interrupted'
  mergeCommit: string | null
  rollbackCommit: string | null
  pendingCommit: string | null
}
export interface MergeFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
  before: MergeVersion | null
  after: MergeVersion | null
  patch: string
  truncated?: boolean
  binary?: boolean
}
interface MergeVersion {
  sha256: string
  size: number
  mode: string
  checkout?: { sha256: string; size: number }
}
export interface MergePreview {
  id: string | null
  operation: MergeOperation
  expiresAt: string | null
  reviewId: string
  snapshotHash: string
  head: string
  branch: string
  choice: string
  baseCommit: string
  files: MergeFile[]
  conflicts: string[]
}
