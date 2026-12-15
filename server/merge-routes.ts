import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { MergeOperation } from '../shared/merge.ts'
import { candidatePlan } from './acceptance.ts'
import { captureSnapshot } from './competition-diff.ts'
import type { Competition } from './competition-store.ts'
import { httpError, inputString } from './http-input.ts'
import { advanceBranch, checkedReceipt, makeCommit, mergeReceipt, verifyMergeCommit, type MergeIdentity } from './merge-git.ts'
import { prepareChanges, verifyAppliedTree, verifyCheckout, verifyDisk } from './merge-plan.ts'
import { resultFields, resultSource, resultStatus, resultTarget, type ResultOptions } from './result-merge.ts'
import { workflowState, type Scheduler } from './scheduler.ts'

type Options = ResultOptions & {scheduler: Scheduler; onChange: () => void}
type Route = { Params: { id: string } }
interface Ticket {
  taskId: string
  reviewId: string
  operation: MergeOperation
  head: string
  fingerprint: string
  expires: number
}

const blocked = (message: string) => httpError(409, message)
const stale = () => blocked('预览已失效或内容已变化，请重新预览并核对。')

export function mergeIdentity(record: Competition): MergeIdentity {
  const review = record.review
  if (!review?.targetBranch || !review.targetHead || !review.snapshotHash || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(review.targetHead)) {
    throw blocked('审批缺少有效的目标版本或快照。')
  }
  return { taskId: record.taskId, reviewId: review.id, runId: review.runId, choice: review.choice,
    branch: review.targetBranch, baseCommit: review.targetHead, snapshotHash: review.snapshotHash }
}

export async function assertReviewOpen(project: string, record: Competition) {
  if (await mergeReceipt(project, record.taskId)) {
    throw blocked('已有合并操作记录，不能再修改本次验收、融合或审查。')
  }
}

export function registerMergeRoutes(app: FastifyInstance, options: Options) {
  const {store, dataDir, desktopRoot, scheduler, onChange} = options
  // 一次性凭证只在本进程保存摘要。重启、超时或重新提交均要求重新预览。
  const tickets = new Map<string, Ticket>()
  const takeTicket = (body: unknown, taskId: string, reviewId: string, operation: MergeOperation) => {
    const id = inputString(body, 'previewId', 64)
    const expected = inputString(body, 'expectedHead', 64)
    const ticket = tickets.get(id)
    tickets.delete(id)
    if (!ticket || ticket.taskId !== taskId || ticket.reviewId !== reviewId || ticket.operation !== operation
      || ticket.head !== expected || ticket.expires <= Date.now()) throw stale()
    return ticket
  }
  async function handle(taskId: string, body: unknown, confirm: boolean, direct = false) {
    const operation = inputString(body, 'operation', 12)
    const allowed = [...(direct ? resultFields : ['reviewId']), 'operation', ...(confirm ? ['confirm', 'expectedHead', 'previewId'] : [])]
    if ((operation !== 'merge' && operation !== 'rollback') || (confirm && (body as { confirm?: unknown }).confirm !== true)
      || Object.keys(body as object).some(key => !allowed.includes(key))) {
      throw httpError(400, '请使用当前预览并明确确认合并或回退。')
    }
    const task = store.tasks.get(taskId)
    if (!task) throw httpError(404, '找不到协作任务。')
    const project = store.getProject(task.projectId)!.path
    const target = direct ? resultTarget(taskId, body) : undefined
    const source = target && resultSource(options, task, project, target, operation)
    const reviewId = source?.identity.reviewId ?? inputString(body, 'reviewId', 64)
    const ticket = confirm ? takeTicket(body, taskId, reviewId, operation) : undefined
    const record = direct ? undefined : store.competitions.get(taskId)
    const review = record?.review
    if (!source && (!record || !review?.snapshotHash || review.id !== reviewId || !review.targetBranch || review.targetHead !== task.baseCommit)) {
      throw blocked('请先核对最新验收并完成人工选择。')
    }
    const identity = source?.identity ?? mergeIdentity(record!)
    const release = scheduler.acquire({ taskId, runId: randomUUID(), kind: 'merge', slots: 0,
      paths: [project, ...(source?.paths ?? record!.candidates.map(c => c.path))] })
    try {
      const receipt = await mergeReceipt(project, taskId)
      if (operation === 'merge' ? receipt : receipt?.status !== 'merged' || !receipt.mergeCommit) {
        throw blocked('当前合并状态无法执行此操作，请刷新后核对本地记录。')
      }
      const head = operation === 'merge' ? task.baseCommit : receipt!.mergeCommit!
      const snapshot = source ? await source.snapshot(operation === 'rollback' ? head : undefined)
        : store.competitions.reviewedSnapshot(taskId, reviewId)
      const restoreHash = operation === 'rollback' ? await verifyMergeCommit(project, identity, head, snapshot) : undefined
      const inspect = async () => {
        const plan = await prepareChanges(project, identity, snapshot, operation, head, restoreHash)
        if (operation === 'merge' && record && review) {
          const current = store.tasks.get(taskId)!
          const shared = current.handoffs.filter(h => h.target === 'both').sort((a, b) => b.revision - a.revision)[0]
          if ((shared?.revision ?? null) !== record.handoffRevision) {
            plan.preview.conflicts.push('共同交接版本已改变，当前审批仅适用于原交接。请核对后新建任务。')
          }
          const candidate = record.candidates.find(c => c.id === review.candidateId)!
          try {
            const location = candidatePlan(current, project, dataDir, desktopRoot, candidate)
            const live = await captureSnapshot(project, location, task.baseCommit)
            if (live.hash !== snapshot.hash) throw blocked('候选文件与已审核快照不一致，请重新验收。')
          } catch (error) {
            plan.preview.conflicts.push(error instanceof Error ? error.message : '无法核对候选工作区。')
          }
        } else if (operation === 'rollback') {
          await verifyAppliedTree(project, head, plan.preview.files, 'before')
        }
        if (ticket && (ticket.head !== head || ticket.fingerprint !== plan.fingerprint || plan.preview.conflicts.length
          || ticket.expires <= Date.now())) throw blocked(plan.preview.conflicts[0] ?? stale().message)
        return plan
      }
      const { preview, fingerprint, crlfHash, exactCheckout } = await inspect()
      if (!ticket) {
        if (!preview.conflicts.length) {
          for (const [id, item] of tickets) if (item.expires <= Date.now()) tickets.delete(id)
          if (tickets.size >= 128) tickets.delete(tickets.keys().next().value!)
          const expires = Date.now() + 5 * 60_000
          preview.id = randomUUID()
          preview.expiresAt = new Date(expires).toISOString()
          tickets.set(preview.id, { taskId, reviewId, operation, head, fingerprint, expires })
        }
        return { preview }
      }
      const commit = await makeCommit(project, identity, head, operation, snapshot, crlfHash)
      if (operation === 'merge') await verifyMergeCommit(project, identity, commit, snapshot)
      await verifyAppliedTree(project, commit, preview.files)
      await advanceBranch(project, identity, operation, head, commit, {
        // 此时 Git 已锁定目标引用。再次检查预览、候选和持久化审批，防止在构造提交时发生变化。
        finalCheck: async () => {
          await inspect()
          if (target) {
            const current = store.tasks.get(taskId)
            if (!current) throw stale()
            const checked = resultSource(options, current, project, target, operation)
            if (JSON.stringify(checked.identity) !== JSON.stringify(identity)) throw stale()
            if (operation === 'merge') await checked.snapshot()
          } else if (store.competitions.reviewedSnapshot(taskId, reviewId).hash !== snapshot.hash) throw stale()
        },
        beforeWrite: async () => {
          await verifyDisk(project, preview.files, 'before')
          if (ticket.expires <= Date.now()) throw stale()
        },
        afterWrite: () => verifyCheckout(project, commit, preview.files),
        restoreCRLF: !!restoreHash,
        exactCheckout,
      })
      const verified = await checkedReceipt(project, identity)
      if (!record) return {receipt: verified, choice: identity.choice, target}
      record.merge = verified
      record.workflow = workflowState({ task, competition: record })
      return { competition: record }
    } finally {
      release()
      if (confirm) onChange()
    }
  }
  app.post<Route>('/api/tasks/:id/merge/preview', request => handle(request.params.id, request.body, false))
  app.post<Route>('/api/tasks/:id/merge/confirm', request => handle(request.params.id, request.body, true))
  app.get<Route>('/api/tasks/:id/result-merge', request => {
    const task = store.tasks.get(request.params.id)
    if (!task) throw httpError(404, '找不到协作任务。')
    return resultStatus(options, task, store.getProject(task.projectId)!.path)
  })
  app.post<Route>('/api/tasks/:id/result-merge/preview', request => handle(request.params.id, request.body, false, true))
  app.post<Route>('/api/tasks/:id/result-merge/confirm', request => handle(request.params.id, request.body, true, true))
}
