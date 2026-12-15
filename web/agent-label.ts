import type {AgentInfo, AgentSelection} from '../shared/agents.ts';

export function configuredModel(agent: AgentInfo) {
  const config = agent.defaultModel;
  return config ? [config.model, config.reasoningEffort].filter(Boolean).join(' · ') : 'CLI 默认';
}

export function modelLabel({agent, value}: {agent?: AgentInfo; value: AgentSelection}) {
  if (!agent) return '不可用';
  const model = value.model ? [value.model, value.reasoningEffort].filter(Boolean).join(' · ') : configuredModel(agent);
  return agent.name + ' ' + model;
}
