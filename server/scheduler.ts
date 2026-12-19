import path from 'node:path'
import type { AcceptanceLane } from '../shared/acceptance.ts'
import type { Competition, Fusion, Review } from './competition-store.ts'
import { httpError } from './http-input.ts'
import type { Task } from './task-store.ts'

export type JobKind = 'chat' | 'prepare' | 'implement' | 'pair' | 'fusion' | 'improve' | 'verify' | 'result-check' | 'review' | 'merge' | 'preview'
export interface ScheduleRequest {
  taskId: string
  runId: string
  kind: JobKind
  paths: readonly string[]
  slots: number
}

// 路径可能尚未创建。这里只比较规范路径，真实工作树身份仍由 Git 预检负责。
// 保留末尾分隔符，使父子目录互斥，但 repo 和 repo-other 可并行。
function directoryKey(value: string) {
  if (!value.trim() || value.includes('\0')) throw httpError(400, '工作区锁路径无效。')
  const windows = process.platform === 'win32' || /^(?:[a-z]:[\\/]|\\\\)/i.test(value)
  const key = windows ? path.win32.toNamespacedPath(path.win32.resolve(value)).toLowerCase() : path.resolve(value)
  const separator = windows ? '\\' : '/'
  return key.endsWith(separator) ? key : key + separator
}

export class Scheduler {
  private readonly capacity: number
  private readonly active = new Map<string, ScheduleRequest>()
  private occupied = 0
  private closed = false

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('执行容量必须是正整数。')
    this.capacity = capacity
  }

  get busy() { return this.active.size > 0 }
  get usedSlots() { return this.occupied }

  has(taskId: string, kind?: JobKind): boolean {
    for (const job of this.active.values()) {
      if (job.taskId === taskId && (kind === undefined || job.kind === kind)) return true
    }
    return false
  }

  acquire({ taskId, runId, kind, paths, slots }: ScheduleRequest): () => void {
    if (this.closed) throw httpError(409, '工作台正在关闭。')
    if (!taskId.trim() || !runId.trim() || !Number.isSafeInteger(slots) || slots < 0) {
      throw httpError(400, '任务、执行标识或名额数量无效。')
    }
    if (this.active.has(runId)) throw httpError(409, '本次执行已在进行。')
    if (slots > this.capacity - this.occupied) throw httpError(409, '可用执行名额不足，请等待当前执行结束。')
    const keys = [...new Set(paths.map(directoryKey))]
    for (const job of this.active.values()) {
      // 只读对话可并发查看同一目录，写入、生成快照和审查仍须独占相关工作区。
      if (kind === 'chat' && job.kind === 'chat') continue
      if (keys.some(key => job.paths.some(held => key.startsWith(held) || held.startsWith(key)))) {
        throw httpError(409, '工作区正在使用，请等待当前执行结束。')
      }
    }
    // 所有检查都在登记前同步完成。零名额任务仍可占用路径，空路径会话只占名额。
    const job = { taskId, runId, kind, paths: keys, slots }
    this.active.set(runId, job)
    this.occupied += slots
    return () => {
      // 比对登记对象，避免旧的 finally 在 runId 被复用后释放新任务。
      if (this.active.get(runId) !== job) return
      this.active.delete(runId)
      this.occupied -= slots
    }
  }

  close(): void { this.closed = true }
}

export type ExecutionStatus = 'running' | 'cancelling' | 'verifying' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
const transitions: Record<ExecutionStatus, readonly ExecutionStatus[]> = {
  running: ['cancelling', 'verifying', 'succeeded', 'failed', 'cancelled', 'interrupted'],
  cancelling: ['cancelled', 'failed', 'interrupted'],
  verifying: ['succeeded', 'failed', 'interrupted'],
  succeeded: [], failed: [], cancelled: [], interrupted: [],
}

export function transition<T extends ExecutionStatus>(from: ExecutionStatus, to: T): T {
  if (!transitions[from].includes(to)) throw httpError(409, '执行状态不能从 ' + from + ' 变更为 ' + to + '。')
  return to
}

export type WorkflowState = Task['status'] | 'implementing' | 'fusing' | 'cancelling' | 'failed' | 'cancelled'
  | 'awaiting_verification' | 'verifying' | 'verification_failed' | 'web_checked' | 'awaiting_review' | 'selected' | 'deferred'
  | 'merged' | 'rolled_back' | 'merge_interrupted'

interface WorkflowInput {
  task: Pick<Task, 'status'>
  competition?: (Pick<Competition, 'status' | 'acceptance' | 'merge'> & {
    fusion?: Pick<Fusion, 'status' | 'baseRunId' | 'kind'>
    review?: Pick<Review, 'choice' | 'runId'>
  }) | null
  verifying?: boolean
}

export function passed(lane: AcceptanceLane, total: number): boolean {
  return !!lane.snapshot && !lane.error && total > 0 && lane.passed === total
    && lane.results.length === total && lane.results.every(result => result.status === 'passed')
}

export function workflowState({ task, competition, verifying }: WorkflowInput): WorkflowState {
  if (task.status !== 'ready' || !competition) return task.status
  if (competition.merge) return competition.merge.status === 'interrupted' ? 'merge_interrupted' : competition.merge.status
  const { acceptance: run, fusion, review } = competition
  const status = fusion?.status ?? competition.status
  if (status === 'running') return fusion ? 'fusing' : 'implementing'
  if (status === 'cancelling') return 'cancelling'
  if (status === 'verifying' || verifying) return 'verifying'
  if (fusion?.kind === 'web' && status === 'succeeded') return 'web_checked'
  if (run?.legacy) return 'awaiting_verification'

  // 生成 C 之前的验收只覆盖 A/B。执行失败或中断后，可以通过重新验收检查已保留的产物。
  if (!run || (fusion && run.id === fusion.baseRunId)) {
    if (status === 'interrupted' || status === 'cancelled') return status
    return status === 'succeeded' ? 'awaiting_verification' : 'failed'
  }
  const choice = review?.runId === run.id ? review.choice : undefined
  if (choice === 'defer') return 'deferred'
  const eligible = run.lanes.filter(lane => passed(lane, run.suite.cases.length))
  if (!eligible.length) return 'verification_failed'
  return eligible.some(lane => lane.slot === choice) ? 'selected' : 'awaiting_review'
}
