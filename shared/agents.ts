export interface ModelConfig {
  model: string
  reasoningEffort?: string
}

export interface ModelOption {
  model: string
  efforts: string[]
}

export interface AgentCapabilities {
  readOnly: boolean
  imageInput?: boolean
  write: boolean
  resume: boolean
  streaming: boolean
  cancellation: boolean
  usage: boolean
  interactiveApproval: boolean
}

export interface AgentInfo {
  id: string
  name: string
  installed: boolean
  version: string | null
  detail?: string
  capabilities: AgentCapabilities
  defaultModel: ModelConfig | null
  models: ModelOption[]
  /** 账号明确拒绝过的型号。不从缓存目录推断账号权限。 */
  unavailableModels?: string[]
}

// 不指定 model 时采用工作台配置。显式指定模型时，推理档位仅取本次选择。
export interface AgentSelection {
  agentId: string
  model?: string
  reasoningEffort?: string
}

export function supportsRole(agent: AgentInfo, mode: 'write' | 'readOnly'): boolean {
  return agent.installed && agent.capabilities[mode] && agent.capabilities.cancellation
}

export function modelBlocked(agent: AgentInfo, model = agent.defaultModel?.model): boolean {
  return !!model && !!agent.unavailableModels?.includes(model)
}
