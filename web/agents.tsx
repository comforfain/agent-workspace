import { createContext, useContext, useState } from 'react';
import { modelBlocked, supportsRole, type AgentInfo, type AgentSelection } from '../shared/agents';
import type { Workspace } from './api';
import type { PairRun } from '../shared/pair';
import { configuredModel } from './agent-label';
export { configuredModel, modelLabel } from './agent-label';

export const AgentContext = createContext<Pick<Workspace, 'agents' | 'defaultAgentId' | 'canCheckResult' | 'canSummarizeResult' | 'canStartSolo' | 'canOpenFolder'> | null>(null);

export function useDefaultAgent() {
  const directory = useContext(AgentContext);
  return directory?.agents.find(item => item.id === directory.defaultAgentId);
}

export function executionAgentId(execution: {id: string; agentId?: string}) {
  // 引擎选择功能上线前的执行全部由 Codex 完成。
  return execution.agentId ?? 'codex';
}

export type DeniedModel = {agentId: string; model: string | null};

export function selectableAgent(agent: AgentInfo, denied: readonly DeniedModel[] = []) {
  const blocked = new Set(agent.unavailableModels);
  for (const item of denied) if (agent.id === item.agentId && item.model) blocked.add(item.model);
  if (!blocked.size) return agent;
  return {...agent, models: agent.models.filter(item => !blocked.has(item.model)), unavailableModels: [...blocked]};
}

// 仅沿用当前目录里仍可用的选择。原来的思考档位也需要重新核对。
export function previousChoice(agent: AgentInfo, previous: PairRun['reviewer']): AgentSelection {
  const agentId = agent.id;
  const option = previous?.agentId === agentId && agent.models.find(item => item.model === previous.model);
  if (option) {
    const effort = previous.reasoningEffort;
    return effort && option.efforts.includes(effort)
      ? {agentId, model: option.model, reasoningEffort: effort} : {agentId, model: option.model};
  }
  return modelBlocked(agent) && agent.models.length ? {agentId, model: agent.models[0].model} : {agentId};
}

export function useAssignment(preset?: AgentSelection, mode: 'write' | 'readOnly' = 'write',
  denied?: readonly DeniedModel[]) {
  const directory = useContext(AgentContext);
  const available = (directory?.agents ?? []).map(item => selectableAgent(item, denied));
  const agents = mode === 'readOnly' ? available.filter(item => item.id === directory?.defaultAgentId) : available;
  const [value, change] = useState<AgentSelection>(() => preset ?? {agentId: directory?.defaultAgentId ?? ''});
  const agent = agents.find(item => item.id === value.agentId);
  const model = agent?.models.find(item => item.model === value.model);
  const canRun = !!agent && supportsRole(agent, mode);
  const defaultBlocked = !!agent && modelBlocked(agent);
  const allowed = canRun && (value.model === undefined ? !defaultBlocked : !!model)
    && (value.reasoningEffort === undefined || !!model?.efforts.includes(value.reasoningEffort));
  return {agents, agent, model, value, change, allowed, canRun, mode, defaultBlocked};
}

export function AgentPicker({slot, selection, busy, label = '方案 ' + slot}: {
  slot: string; selection: ReturnType<typeof useAssignment>; busy: boolean; label?: string;
}) {
  const {agents, agent, model, value, change, allowed, canRun, mode, defaultBlocked} = selection;
  const review = mode === 'readOnly';
  const configured = agent ? configuredModel(agent) : '不可用';
  return <fieldset className="agent-picker" disabled={busy}>
    <legend>{label}</legend>
    <label>执行引擎<select aria-label={`${label} 执行引擎`} value={value.agentId} disabled={review}
      onChange={e => change({agentId: e.target.value})}>
      {!agent && <option value={value.agentId} disabled>未找到引擎</option>}
      {agents.map(item => <option key={item.id} value={item.id} disabled={!supportsRole(item, mode)}>
        {item.name}{!item.installed ? ' · 未安装' : !item.capabilities[mode] ? (review ? ' · 不支持只读' : ' · 不支持写入') : !item.capabilities.cancellation ? ' · 无法停止' : ''}
      </option>)}
    </select></label>
    <label>模型<select aria-label={`${label} 模型`} value={value.model ?? ''} disabled={!canRun || !agent?.models.length && !value.model}
      onChange={e => change(e.target.value ? {agentId: value.agentId, model: e.target.value} : {agentId: value.agentId})}>
      <option value="" disabled={defaultBlocked}>{defaultBlocked ? '默认模型不可用，请重新选' : '工作台配置 · ' + configured}</option>
      {value.model && !model && <option value={value.model} disabled>{value.model} · 已不可用</option>}
      {agent?.models.map(item => <option key={item.model} value={item.model}>{item.model}</option>)}
    </select></label>
    <label>推理档位<select aria-label={`${label} 推理档位`} value={value.reasoningEffort ?? ''} disabled={!canRun || !model?.efforts.length && !value.reasoningEffort}
      onChange={e => change({agentId: value.agentId, model: value.model, reasoningEffort: e.target.value || undefined})}>
      <option value="">{!value.model && agent?.defaultModel?.reasoningEffort ? agent.defaultModel.reasoningEffort : 'CLI 默认'}</option>
      {value.reasoningEffort && !model?.efforts.includes(value.reasoningEffort) &&
        <option value={value.reasoningEffort} disabled>{value.reasoningEffort} · 已不可用</option>}
      {model?.efforts.map(item => <option key={item}>{item}</option>)}
    </select></label>
    {defaultBlocked && !value.model ? <p className="warning" role="alert">{agent?.models.length
      ? '当前账号用不了默认模型。请从列表里选一个其他模型。' : '当前账号用不了默认模型，暂时没有其他可选模型。'}</p>
      : !allowed ? <p className="warning" role="alert">{review ? '只读审查需要可用的默认引擎和模型。' : '请选择支持写入的已安装引擎和可用模型。'}</p>
      : !agent?.models.length && <p className="quiet">未发现本机模型缓存，将沿用工作台配置。</p>}
  </fieldset>;
}

export function ModelHint() {
  return <p className="quiet">列表来自这台电脑，能否使用还要看账号权限。选定模型后可以调整推理档位，拿不准就保留默认值。</p>;
}
