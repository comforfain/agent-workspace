import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentBinding, AgentHandle, AgentRegistry } from './agents.ts'
import { httpError } from './http-input.ts'

export const badResponse = () => httpError(502, '未收到可核验的评审建议，请手动选择。')

// 所有评审都运行在单独的临时空目录，不续接执行会话。仅接受最终文本，工具调用会终止评审。
export async function reviewSession(agents: AgentRegistry, binding: AgentBinding, prompt: string, controller: AbortController,
  images?: readonly Buffer[]) {
  const { signal } = controller
  const directory = await mkdtempDisposable(join(tmpdir(), 'aw-advice-'))
  let response = ''
  let denied: string | undefined
  let handle: AgentHandle | undefined
  const cancelled = Promise.withResolvers<never>()
  let grace: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    // 让原生适配器有时间清理进程树，同时给不能正常结束的适配器设置上限。
    grace = setTimeout(() => cancelled.reject(signal.reason), 6000)
    grace.unref()
    try { handle?.cancel() } catch { cancelled.reject(signal.reason) }
  }
  try {
    signal.throwIfAborted()
    try {
      handle = agents.start(binding, {
        mode: 'readOnly', cwd: directory.path, prompt, nativeSessionId: null, ...(images && {images}), onSessionId() {},
        onEvent(event) {
          if (event.kind === 'tool') controller.abort(httpError(502, '评审尝试调用工具，已取消并丢弃结果。'))
          if (event.kind === 'assistant') {
            if (event.text.length > 4096) controller.abort(badResponse())
            else response = event.text
          }
        },
      })
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, { once: true })
      const result = await Promise.race([handle.done, cancelled.promise])
      if (result.modelDenial && !result.cancelled) denied = result.error
      if (!result.ok || result.cancelled) throw badResponse()
    } catch {
      signal.throwIfAborted()
      if (denied) throw httpError(409, denied)
      if (images) throw httpError(409, '未能完成图片评审。请检查本机 Codex 运行状态、图片支持和可用额度。不会自动重试。')
      throw httpError(502, '默认模型未完成只读评审，未更改人工审查记录。')
    }
    signal.throwIfAborted()
    return response
  } finally {
    signal.removeEventListener('abort', cancel)
    clearTimeout(grace)
    await directory.remove()
  }
}
