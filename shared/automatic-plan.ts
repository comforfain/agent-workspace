import { modelBlocked, supportsRole, type AgentInfo, type AgentSelection } from './agents.ts'

export type AutomaticAssignments = { A: AgentSelection; B: AgentSelection }
export type TeamMode = 'automatic' | 'pair' | 'compare'

// 只使用本机目录里有的型号和档位。普通备选沿用该型号自己的默认档位。
function alternative(agent: AgentInfo, preferred: string, exclude?: string): AgentSelection | undefined {
  const options = agent.models.filter(item => item.model !== exclude && !modelBlocked(agent, item.model))
  const match = options.find(item => item.model === preferred && item.efforts.includes('low'))
  if (match) return {agentId: agent.id, model: match.model, reasoningEffort: 'low'}
  if (options.length) return {agentId: agent.id, model: options[0].model}
}

function primary(agent: AgentInfo, preferred: string): AgentSelection | undefined {
  return modelBlocked(agent) ? alternative(agent, preferred) : {agentId: agent.id}
}

export function recommendedWriter(agents: AgentInfo[], defaultAgentId: string) {
  const preferred = agents.find(agent => agent.id === defaultAgentId)
  const candidates = preferred ? [preferred, ...agents.filter(agent => agent !== preferred)] : agents
  for (const writer of candidates) {
    if (!supportsRole(writer, 'write')) continue
    const A = primary(writer, 'gpt-6.1-terra')
    if (A) return {writer, A}
  }
}

export function automaticAssignments(agents: AgentInfo[], defaultAgentId: string,
  mode: TeamMode = 'automatic'): AutomaticAssignments | undefined {
  const reviewer = agents.find(agent => agent.id === defaultAgentId)
  // 网页自动点评固定沿用默认配置。双人协作可以另选检查型号，各做一版无需只读助手。
  if (mode !== 'compare' && (!reviewer || !supportsRole(reviewer, 'readOnly') ||
      (mode === 'automatic' && modelBlocked(reviewer)))) return

  const preferred = recommendedWriter(agents, defaultAgentId)
  if (!preferred) return
  const {writer, A} = preferred
  if (mode === 'pair' && reviewer && reviewer.id !== writer.id) {
    const B = primary(reviewer, 'gpt-6.1-sol')
    return B && {A, B}
  }
  const B = alternative(writer, 'gpt-6.1-sol', A.model ?? writer.defaultModel?.model)
  return { A, B: B ?? {...A} }
}
