import {api} from './api.ts';
import type {WorkMode} from './task-flow.tsx';
import type {AgentSelection} from '../shared/agents.ts';

export type ManualModels = {A: AgentSelection; B?: AgentSelection};
export type ManualRequest = {requestId: string; mode: WorkMode; compareRepair: boolean; models?: ManualModels};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// 仅保留选择器能给出的字段。恢复时仍由当前模型目录校验账号、型号和档位。
function selection(item: unknown): AgentSelection | undefined {
  if (!record(item)) return;
  const {agentId, model, reasoningEffort} = item;
  if (typeof agentId !== 'string' || !agentId.trim()) return;
  if (model === undefined && reasoningEffort === undefined) return {agentId};
  if (typeof model !== 'string' || !model.trim()) return;
  if (reasoningEffort === undefined) return {agentId, model};
  if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) return {agentId, model, reasoningEffort};
}

export function manualModels(mode: WorkMode, input?: {A?: unknown; B?: unknown}): ManualModels | undefined {
  const A = selection(input?.A);
  if (!A) return;
  if (mode === 'solo') return {A};
  const B = selection(input?.B);
  return B ? {A, B} : undefined;
}

// 从本次确认的请求取出选择。记住模型和真正启动共用检查，恢复时不带入启动授权。
export function manualStartModels(mode: WorkMode, body: unknown): ManualModels {
  if (!record(body) || body.confirmWrite !== true) throw new Error('请先确认这次分工和模型。');
  const {writer, reviewer, assignments, confirmReview, confirmRepair} = body;
  let models: ManualModels | undefined;
  if (mode === 'solo' && body.mode === 'solo' && reviewer === undefined && assignments === undefined &&
      confirmReview === undefined && confirmRepair === undefined) {
    models = manualModels(mode, {A: writer});
  } else if (mode === 'pair' && body.mode === undefined && assignments === undefined &&
      confirmReview === true && confirmRepair === true) {
    models = manualModels(mode, {A: writer, B: reviewer});
  } else if (mode === 'compare' && body.mode === undefined && writer === undefined && reviewer === undefined &&
      confirmReview === undefined && typeof confirmRepair === 'boolean' && record(assignments) &&
      Object.keys(assignments).length === 2 && Object.hasOwn(assignments, 'A') && Object.hasOwn(assignments, 'B')) {
    models = manualModels(mode, assignments);
  }
  if (!models) throw new Error('分工或模型有变化，请重新确认。');
  return models;
}

export function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}

const storageKey = (draft: string) => 'agent-workspace.task.' + draft + '.pendingCreation';
const temporary = new Map<string,ManualRequest | null>();

// 先记编号和模型再提交，不保存需求或启动授权。
export function pendingRequest(draft: string): ManualRequest | undefined {
  const key = storageKey(draft);
  if (temporary.has(key)) return temporary.get(key) ?? undefined;
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (validRequestId(item?.requestId) && ['solo','pair','compare'].includes(item.mode) &&
        typeof item.compareRepair === 'boolean') {
      const {requestId, mode, compareRepair} = item;
      const models = manualModels(mode, item.models);
      return {requestId, mode, compareRepair, ...(models && {models})};
    }
  } catch { /* 浏览器存储不可用时，保留当前页面的保护。 */ }
}

function store(draft: string, request: ManualRequest | null) {
  const key = storageKey(draft);
  try {
    if (request) sessionStorage.setItem(key, JSON.stringify(request));
    else sessionStorage.removeItem(key);
    temporary.delete(key);
  } catch { temporary.set(key, request); }
}

// 只有明确查过且尚未找到的编号可以复用。切页后旧组件不能替新组件开启另一轮。
export function reserveRequest(draft: string, mode: WorkMode, compareRepair: boolean, checkedId?: string, choices?: ManualModels) {
  const current = pendingRequest(draft);
  if (current && current.requestId !== checkedId) return {pending:current} as const;
  const models = manualModels(mode, choices);
  const request = {requestId:current?.requestId ?? checkedId ?? crypto.randomUUID(),mode,compareRepair,...(models && {models})};
  store(draft,request);
  return {request} as const;
}

export function releaseRequest(draft: string, requestId: string) {
  if (pendingRequest(draft)?.requestId === requestId) store(draft,null);
}

export async function lookupRequest(projectId: string, requestId: string, signal: AbortSignal, get = api) {
  if (!validRequestId(requestId)) throw new Error('保存编号无效。');
  const result = await get<{taskId:unknown}>('/projects/' + encodeURIComponent(projectId) +
    '/task-requests/' + requestId, undefined, signal);
  if (result?.taskId === null || validRequestId(result?.taskId)) return result.taskId;
  throw new Error('无法确认上次保存的结果。');
}
