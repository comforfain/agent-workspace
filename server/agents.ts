import type { AgentInfo, ModelConfig } from '../shared/agents.ts'
import { isModelDenied, modelDenialEvidence, modelDeniedMessage } from '../shared/model-access.ts'
import { isModelId } from './settings.ts'
import { httpError } from './http-input.ts'
import { isVisualBatch } from './visual-png.ts'

export interface AgentEvent {
  kind: 'assistant' | 'tool' | 'info' | 'error'
  text: string
}

interface BaseRequest {
  prompt: string
  cwd: string
  onSessionId: (id: string) => void
  onEvent: (event: AgentEvent) => void
}

// 只读会话才允许续接。每次写入从新会话开始，不能带入另一候选的私有上下文。
export type AgentRequest = BaseRequest & (
  | { mode: 'readOnly'; nativeSessionId: string | null; images?: readonly Buffer[] }
  | { mode: 'write'
      onCommand: (result: { command: string; exitCode: number }) => void
      onUsage: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }) => void }
)
export interface AgentResult {
  ok: boolean
  cancelled: boolean
  error?: string
  modelDenial?: string
  // 只有原生适配器确认写入回合完整、停树成功且输出排空，才允许上层另行核对本机文件。
  exitTimedOut?: true
}

// 仅供写入调用方进入本地复核。不能单凭错误文字放行，也不能把该标志当作验收通过。
export function needsOutputCheck(agentId: string, result: AgentResult) {
  return agentId === 'codex' && !result.ok && !result.cancelled && result.exitTimedOut === true
}

export interface AgentHandle {
  done: Promise<AgentResult>
  cancel: () => void
}

export interface AgentAdapter {
  info: AgentInfo
  start?: (input: AgentRequest, config: ModelConfig | null) => AgentHandle
}

export interface AgentBinding {
  agentId: string
  model: string | null
  reasoningEffort: string | null
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export const modelRefusalWindow = 24 * 60 * 60 * 1000

export class AgentRegistry {
  readonly defaultAgentId: string
  private adapters = new Map<string, AgentAdapter>()
  private deniedUntil = new Map<string, number>()

  constructor(defaultAgentId: string, adapters: readonly AgentAdapter[]) {
    this.defaultAgentId = defaultAgentId
    for (const adapter of adapters) {
      const { id } = adapter.info
      if (!id || this.adapters.has(id)) throw new Error('Agent 标识缺失或重复。')
      this.adapters.set(id, adapter)
    }
    if (!this.adapters.has(defaultAgentId)) throw new Error('找不到默认 Agent。')
  }

  // 缓存里有型号并不代表本次登录有权限。只记账号明确拒绝的型号，避免临时错误永久屏蔽。
  noteRefusal(binding: AgentBinding, error: unknown, when = Date.now()) {
    const { agentId, model } = binding
    if (agentId !== 'codex' || !isModelId(model) || !isModelDenied(error, model)) return
    const expires = when + modelRefusalWindow
    if (when <= Date.now() && expires > Math.max(Date.now(), this.deniedUntil.get(model) ?? 0)) {
      this.deniedUntil.set(model, expires)
    }
  }

  private checkAccess(id: string, model?: string | null) {
    if (id === 'codex' && model && (this.deniedUntil.get(model) ?? 0) > Date.now()) {
      throw httpError(409, modelDeniedMessage(model))
    }
  }

  list(): AgentInfo[] {
    const now = Date.now()
    for (const [id, expires] of this.deniedUntil) if (expires <= now) this.deniedUntil.delete(id)
    return Array.from(this.adapters.values(), ({info}) => {
      if (info.id !== 'codex' || !this.deniedUntil.size) return info
      return {...info, unavailableModels: [...this.deniedUntil.keys()],
        models: info.models.filter(m => !this.deniedUntil.has(m.model))}
    })
  }

  get defaultName() { return this.adapters.get(this.defaultAgentId)!.info.name }

  private executable(id: string, mode: AgentRequest['mode'], resume = false) {
    const adapter = this.adapters.get(id)
    if (!adapter) throw httpError(400, '未知的 Agent。')
    const { installed, capabilities, name } = adapter.info
    if (!installed) throw httpError(409, '本机未检测到可用的 ' + name + '。')
    if (!adapter.start || !capabilities[mode] || !capabilities.cancellation) {
      throw httpError(409, name + ' 尚不支持本次执行，未启动任何会话。')
    }
    if (resume && !capabilities.resume) throw httpError(409, name + ' 尚不支持续接会话。')
    return adapter
  }

  // 模型只随本轮消息提交。会话所属引擎和续聊 ID 始终由服务端决定。
  checkChatRequest(input: unknown, kind: 'session' | 'message' = 'session') {
    if (!object(input)) throw httpError(400, '请提供会话参数。')
    if (['images', 'image', 'imagePaths', 'attachments'].some(key => Object.hasOwn(input, key))) {
      throw httpError(400, '普通会话不接受图片附件或本机图片路径。')
    }
    if (input.agentId !== undefined && input.agentId !== this.defaultAgentId) {
      throw httpError(409, '只读会话仅支持当前默认 Agent。')
    }
    if (kind === 'message' && Object.hasOwn(input, 'discussion')) {
      const pair = input.discussion
      if (Object.keys(input).some(key => key !== 'text' && key !== 'discussion') || !object(pair) ||
          Object.keys(pair).length !== 2 || !object(pair.A) || !object(pair.B)) {
        throw httpError(400, '双人讨论需要单独指定 A、B 的模型设置。')
      }
      return { discussion: { A: pair.A, B: pair.B } }
    }
    const allowed = kind === 'message' ? ['agentId', 'text', 'assignment'] : ['agentId', 'projectId', 'slot', 'title']
    if (Object.keys(input).some(key => !allowed.includes(key))) {
      throw httpError(400, '会话参数无效，请在发送消息时选择模型。')
    }
    return { assignment: input.assignment }
  }

  chat(nativeSessionId: string | null, selection?: unknown): AgentBinding {
    return this.resolveSelection(selection, 'readOnly', nativeSessionId !== null)
  }

  write(selection: unknown): AgentBinding {
    return this.resolveSelection(selection, 'write')
  }

  review(selection: unknown): AgentBinding {
    return this.resolveSelection(selection, 'readOnly')
  }

  private resolveSelection(selection: unknown, mode: AgentRequest['mode'], resume = false): AgentBinding {
    const value = selection === undefined ? { agentId: this.defaultAgentId } : selection
    if (!object(value) || typeof value.agentId !== 'string'
      || Object.keys(value).some(k => !['agentId', 'model', 'reasoningEffort'].includes(k))) {
      throw httpError(400, '模型设置无效，请重新选择。')
    }
    const { agentId, model, reasoningEffort } = value
    if (mode === 'readOnly' && agentId !== this.defaultAgentId) {
      throw httpError(409, '只读聊天和审查仅支持当前默认执行引擎。')
    }
    const { info } = this.executable(agentId, mode, resume)
    if (model === undefined && reasoningEffort === undefined) {
      this.checkAccess(agentId, info.defaultModel?.model)
      return { agentId, model: info.defaultModel?.model ?? null, reasoningEffort: info.defaultModel?.reasoningEffort ?? null }
    }
    if (typeof model === 'string') this.checkAccess(agentId, model)
    const option = info.models.find(item => item.model === model)
    if (!option) throw httpError(400, '请选择当前模型目录中的型号，或使用工作台默认配置。')
    if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || !option.efforts.includes(reasoningEffort))) {
      throw httpError(400, '所选模型不支持该推理档位。')
    }
    return { agentId, model: option.model, reasoningEffort: reasoningEffort ?? null }
  }

  // 在申请名额、创建工作区或落盘前整组核验，防止第二路设置无效时第一路已开始计费。
  assignments(slots: readonly string[], input: unknown) {
    if (input !== undefined && (!object(input) || Object.keys(input).length !== slots.length ||
      !slots.every(slot => Object.hasOwn(input, slot)))) throw httpError(400, '请为每个工作区指定一份模型设置。')
    return new Map(slots.map(slot => [slot, this.write(object(input) ? input[slot] : undefined)]))
  }

  start(binding: AgentBinding, request: AgentRequest): AgentHandle {
    if (request.mode === 'readOnly' && binding.agentId !== this.defaultAgentId) {
      throw httpError(409, '此会话不能切换执行引擎。')
    }
    const adapter = this.executable(binding.agentId, request.mode, request.mode === 'readOnly' && request.nativeSessionId !== null)
    this.checkAccess(binding.agentId, binding.model)
    if ('images' in request && request.images !== undefined) {
      if (request.mode !== 'readOnly' || request.nativeSessionId !== null || !adapter.info.capabilities.imageInput) {
        throw httpError(409, '图片评审需要支持图片输入的新只读会话。')
      }
      if (!isVisualBatch(request.images)) {
        throw httpError(400, '图片评审需要两张或三张本机生成的网页截图。')
      }
    }
    const config = binding.model ? { model: binding.model,
      ...(binding.reasoningEffort && { reasoningEffort: binding.reasoningEffort }) } : null
    const handle = adapter.start!(request, config)
    if (binding.agentId !== 'codex' || !binding.model) return handle
    const model = binding.model
    return { cancel: () => handle.cancel(), done: handle.done.then(result => {
      if (result.ok || result.cancelled) return result
      const modelDenial = modelDenialEvidence(result.error, model)
      if (!modelDenial) return result
      this.noteRefusal(binding, modelDenial)
      return {...result, modelDenial, error: modelDeniedMessage(model)}
    }) }
  }
}
