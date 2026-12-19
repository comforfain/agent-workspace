import {api} from './api.ts'

export type TaskResource<T> = {path:string; data:T|null; error:string; syncedAt?:number; retryAfter?:number}

// 限时只用于读取进度、预览和采用记录。写入与撤销不在这里重试。
const taskPath = /^\/tasks\/[^/?#]+(?:\/competition)?$/
const listPath = /^\/(?:projects\/[^/]+\/tasks|tasks\/[^/]+\/preview\/versions)$/
const previewPath = /^\/tasks\/[^/]+\/preview$/
const comparisonPath = /^\/tasks\/[^/?#]+\/preview\/(?:original|versions\/compare)\/[^/?#]+$/
const receiptPath = /^\/tasks\/[^/]+\/result-merge$/

function retryable(reason:unknown) {
  const status = reason && typeof reason === 'object' && 'status' in reason ? reason.status : undefined
  return typeof status !== 'number' || status === 0 || status === 408 || status === 425 || status === 429 ||
    (status >= 500 && status < 600)
}

export function taskReader<T>(path:string, publish:(value:TaskResource<T>)=>void, read = api<T>) {
  const task = taskPath.test(path)
  const preview = previewPath.test(path)
  const comparison = comparisonPath.test(path)
  const receipt = receiptPath.test(path)
  const timed = task || preview || comparison || receipt || listPath.test(path)
  let value:TaskResource<T> = {path,data:null,error:''}
  let active = false
  let pending:AbortController|undefined

  function cancel() {
    const previous = pending
    pending = undefined
    previous?.abort()
  }
  // 新回执优先于先前发出的 GET。不能用失败时间替代上次成功读取的时间。
  function update(data:T) {
    if (!active) return
    cancel()
    value = {path,data,error:'',syncedAt:Date.now()}
    publish(value)
  }
  async function refresh() {
    if (!active) return
    cancel()
    const controller = new AbortController()
    pending = controller
    const signal = controller.signal
    const timer = timed ? setTimeout(() => controller.abort(),15_000) : undefined
    try {
      // 轮询会等 refresh 结束。即使底层读取没有及时响应取消，也要让下一次检查按时开始。
      const cancelled = new Promise<never>((_,reject) =>
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
      const data = await Promise.race([read(path,undefined,signal),cancelled])
      signal.throwIfAborted()
      if (pending !== controller) return
      pending = undefined
      update(data)
    } catch (reason) {
      if (pending !== controller) return
      const error = receipt ? (signal.aborted ? '核对原项目的修改记录超时。' : '暂时无法核对原项目的修改记录。') + '重新查看只读取记录，不会重复提交。'
        : signal.aborted && preview ? '读取预览超时。刷新预览不会重新调用助手。'
        : signal.aborted && comparison ? '读取对比超时。重试不会重新调用助手。'
        : signal.aborted ? '读取任务进度超时，请检查本机工作台连接。'
        : reason instanceof Error && reason.message.trim() ? reason.message : '无法读取任务。'
      // 仅提供下次读取的建议间隔（毫秒），调度由页面负责。成功回执重建 value 时自然清零。
      const {retryAfter,...previous} = value
      const retry = task && (signal.aborted || retryable(reason))
      value = {...previous,error,...(retry && {retryAfter:Math.min(15_000,(retryAfter ?? 1000) * 2)})}
      publish(value)
    } finally {
      clearTimeout(timer)
      if (pending === controller) pending = undefined
    }
  }
  return {
    refresh, update,
    start() { active = true; return refresh() },
    stop() { active = false; cancel() },
  }
}
