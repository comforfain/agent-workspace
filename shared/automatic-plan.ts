import type { AgentInfo, AgentSelection } from './agents.ts'

export type AutomaticAssignments = { A: AgentSelection; B: AgentSelection }

export function automaticAssignments(agents: AgentInfo[], defaultAgentId: string): AutomaticAssignments | undefined {
  const reviewer = agents.find(agent => agent.id === defaultAgentId)
  if (!reviewer?.installed || !reviewer.capabilities.readOnly || !reviewer.capabilities.cancellation) return

  const writable = (agent: AgentInfo) => agent.installed && agent.capabilities.write && agent.capabilities.cancellation
  const writer = writable(reviewer) ? reviewer : agents.find(writable)
  if (!writer) return

  // A 沿用工作台配置。B 只从同一引擎的本机目录选不同型号，不能把未列出的档位传给 CLI。
  const A = { agentId: writer.id }
  const alternatives = writer.models.filter(option => option.model !== writer.defaultModel?.model)
  const preferred = alternatives.find(option => option.model === 'gpt-6.1-sol' && option.efforts.includes('low'))
  if (preferred) return { A, B: { ...A, model: preferred.model, reasoningEffort: 'low' } }

  const other = alternatives[0]
  return { A, B: other ? { ...A, model: other.model } : { ...A } }
}
