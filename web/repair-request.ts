import type {FollowUpSource} from '../shared/follow-up.ts'
import type {ProjectTrialTarget} from '../shared/project-trial.ts'
import {api} from './api.ts'
import {validRequestId} from './manual-request.ts'

export type RepairRequest = {
  taskId:string; projectId?:string; slot:string; target:ProjectTrialTarget; feedback:string
  applied?:{mergeCommit:string; title:string}
}

type Pending = {requestId:string; temporary:boolean}
const sending = new Set<string>()
const memory = new Map<string,Pending|null>()

export function repairRequestKey({taskId,projectId,slot,target,feedback,applied}:RepairRequest) {
  return JSON.stringify([projectId,taskId,slot,target.mode,target.candidateId,target.executionId,
    target.snapshotHash,applied?.mergeCommit,applied?.title.trim(),feedback.trim()])
}

// 浏览器里只保存本次确认内容的摘要和编号，不写入反馈、文件名或标题。
export async function repairFingerprint(signature:string) {
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(signature))
  return 'agent-workspace.repair.'+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
}

export function pendingRepair(key:string):Pending|undefined {
  if (memory.has(key)) return memory.get(key) ?? undefined
  try {
    const requestId = sessionStorage.getItem(key)
    if (validRequestId(requestId)) return {requestId,temporary:false}
  } catch { /* 存储被禁用时只使用当前页面的记录。 */ }
}

function remember(key:string,requestId?:string) {
  try {
    if (requestId) sessionStorage.setItem(key,requestId)
    else sessionStorage.removeItem(key)
    // 提交后浏览器可能临时禁止读取。已发出的编号在当前页面也保留一份。
    if (requestId) memory.set(key,{requestId,temporary:false})
    else memory.delete(key)
  } catch {
    // 删除失败也要防止同页继续使用已完成的旧编号。
    memory.set(key,requestId ? {requestId,temporary:true} : null)
  }
}

type RepairReceipt = {id?:unknown; requestId?:unknown; projectId?:string} & Partial<FollowUpSource>

export async function createRepair(input:RepairRequest, retryId?:string, send=api):Promise<string|undefined> {
  const {taskId,target,feedback,applied} = input
  if (target.taskId !== taskId) throw new Error('这版修改和当前任务对不上，请重新核对。')
  const signature = repairRequestKey(input)
  // 在首次异步操作前锁定相同内容，避免同时点击或返回同一任务后并发发送。
  if (sending.has(signature)) return
  sending.add(signature)
  const path = '/tasks/'+encodeURIComponent(taskId)+(applied ? '/repair-applied' : '/continue')
  const body = {...target,...applied,feedback:feedback.trim(),confirm:true}
  try {
    const key = await repairFingerprint(signature)
    if (pendingRepair(key)?.requestId !== retryId) return
    const requestId = retryId ?? crypto.randomUUID()
    remember(key,requestId)
    let receipt:RepairReceipt
    try {
      receipt = await send(path,{...body,requestId},AbortSignal.timeout(60_000))
    } catch (reason) {
      // 重试被拒绝并不能证明第一次没保存。仅首次明确拒绝时释放编号。
      if (reason instanceof Error && 'status' in reason && typeof reason.status === 'number' &&
          reason.status >= 400 && reason.status < 500 && reason.status !== 408 && reason.status !== 499) {
        if (!retryId) remember(key)
        throw reason
      }
      return
    }
    const id = receipt?.id
    if (validRequestId(id) && id !== taskId && receipt.requestId === requestId &&
        (receipt.projectId === undefined || !input.projectId || receipt.projectId === input.projectId) &&
        (receipt.sourceTaskId === undefined || receipt.sourceTaskId === taskId) &&
        (receipt.choice === undefined || receipt.choice === input.slot) &&
        (receipt.snapshotHash === undefined || receipt.snapshotHash === body.snapshotHash) &&
        (receipt.applied === undefined || receipt.applied === !!applied)) {
      remember(key)
      return id
    }
  } finally {
    sending.delete(signature)
  }
}
