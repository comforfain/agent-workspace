import {modelBlocked, type AgentInfo, type AgentSelection} from '../shared/agents.ts';
import type {Session, Slot} from './api.ts';

export type ChatModelPreferences = Partial<Record<Slot, AgentSelection>> & {savedForTask?: boolean};
const levels: Record<string, string> = {low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高'};
export const effortName = (id?: string) => id ? levels[id] ?? id : '默认';
export const chatModelsKey = 'agent-workspace.chat-models.v1';
let unsaved: ChatModelPreferences | undefined;

// 只记手选的模型和档位，跟随默认的助手仍由工作台为新任务推荐搭配。
export function readChatModelPreferences(): ChatModelPreferences {
  if (unsaved) return unsaved;
  const choices: ChatModelPreferences = {};
  try {
    const saved = JSON.parse(localStorage.getItem(chatModelsKey) || '{}');
    for (const slot of ['A', 'B'] as const) {
      const item = saved?.[slot];
      if (typeof item?.agentId !== 'string' || !item.agentId || typeof item.model !== 'string' || !item.model) continue;
      const {agentId, model, reasoningEffort} = item;
      if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || !reasoningEffort)) continue;
      choices[slot] = reasoningEffort ? {agentId, model, reasoningEffort} : {agentId, model};
    }
  } catch { /* 首次使用或没有存储权限时，沿用默认设置。 */ }
  return choices;
}

export function saveChatModel(slot: Slot, choice?: AgentSelection) {
  const next = {...readChatModelPreferences()};
  if (choice?.model) next[slot] = choice;
  else delete next[slot];
  try {
    localStorage.setItem(chatModelsKey, JSON.stringify(next));
    unsaved = undefined;
  } catch {
    // 写入被浏览器拒绝时，同一页面内的协作任务仍能读到本次选择。
    unsaved = next;
  }
  return next;
}

export function chatModelState(agent: AgentInfo, choice?: AgentSelection) {
  const model = choice?.model ?? agent.defaultModel?.model;
  const effort = choice?.model ? choice.reasoningEffort : agent.defaultModel?.reasoningEffort;
  const models = agent.models.filter(item => !modelBlocked(agent, item.model));
  const option = models.find(item => item.model === model);
  const wrongAgent = !!choice && choice.agentId !== agent.id;
  const blocked = modelBlocked(agent, model);
  const missing = !!choice && (!option || wrongAgent);
  const invalidEffort = !missing && !!choice?.reasoningEffort && !option?.efforts.includes(choice.reasoningEffort);
  // 没有本机目录时仍可用默认配置。手选型号失效时绝不偷偷换成默认型号。
  const problem = blocked ? '当前账号用不了这个模型，请换一个。'
    : missing ? '之前选的模型已不可用，请重新选择。'
    : invalidEffort ? '这个模型不支持原来的思考强度，请重新选择。' : '';
  return {models, model, effort, option, problem, missing, invalidEffort};
}

export type ChatLocation = {projectId: string | null; sessionId: string | null; slot?: Slot; partnerId?: string | null};

// 只接回刚刚切走的会话，不按时间猜测另一位助手该接哪段历史。
export function switchChat(location: ChatLocation, sessions: Session[], slot: Slot): ChatLocation {
  const current = sessions.find(item => item.id === location.sessionId);
  if (current?.workspacePath || (current?.slot ?? location.slot ?? 'A') === slot) return location;
  const partner = sessions.find(item => item.id === location.partnerId && item.projectId === location.projectId &&
    item.slot === slot && !item.workspacePath);
  return {projectId: location.projectId, sessionId: partner?.id ?? null, slot, partnerId: current?.id};
}
