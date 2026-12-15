import type {AutomaticAssignments} from '../shared/automatic-plan.ts';
import type {AutomaticStage} from '../shared/automatic.ts';

export type QueueItem = {
  id: string;
  projectId: string;
  goal: string;
  assignments: AutomaticAssignments;
  modelA: string;
  modelB: string;
  reviewer: string;
  binding: string;
  pipeline: boolean;
  repair: boolean;
  status: 'waiting' | 'starting' | 'active' | 'uncertain' | 'complete' | 'attention' | 'cancelled';
  taskId?: string;
  stage?: AutomaticStage;
};
export type QueueState = {
  items: QueueItem[];
  mode: 'draft' | 'running' | 'paused' | 'done';
  message?: string;
};

export const callLimits = {base: 3, pipeline: 3, repair: 2};
export function queueCalls({pipeline, repair}: Pick<QueueItem, 'pipeline' | 'repair'>) {
  return callLimits.base + (pipeline ? callLimits.pipeline : 0) + (repair ? callLimits.repair : 0);
}

export const emptyQueue = (): QueueState => ({items: [], mode: 'draft'});
export const pendingItem = (queue: QueueState) => queue.items.find(item =>
  item.status === 'active' || item.status === 'starting' || item.status === 'uncertain');
export const hasWaiting = (items: QueueItem[]) => items.some(item => item.status === 'waiting');
export const ended = (item: QueueItem) => ['complete', 'attention', 'cancelled'].includes(item.status);
export const editable = (queue: QueueState) => queue.mode === 'draft' || queue.mode === 'paused';

export function moveWaiting(queue: QueueState, id: string, offset: -1 | 1): QueueState {
  const items = [...queue.items];
  const i = items.findIndex(item => item.id === id && item.status === 'waiting');
  const j = i + offset;
  if (!editable(queue) || i < 0 || items[j]?.status !== 'waiting') return queue;
  [items[i], items[j]] = [items[j], items[i]];
  return {...queue, items};
}

export function removeWaiting(queue: QueueState, id: string): QueueState {
  if (!editable(queue)) return queue;
  const items = queue.items.filter(item => item.id !== id || item.status !== 'waiting');
  if (items.length === queue.items.length) return queue;
  if (!items.length) return emptyQueue();
  if (items.every(ended)) return {items, mode: 'done'};
  return {...queue, items};
}

export function queueSummary(queue: QueueState) {
  const count = (status: QueueItem['status']) => queue.items.filter(item => item.status === status).length;
  const parts = [count('complete') + ' 项完成'];
  for (const [status, label] of [['attention','需要查看'], ['cancelled','已停止'], ['uncertain','待核对'], ['waiting','待执行']] as const) {
    const n = count(status);
    if (n) parts.push(n + ' 项' + label);
  }
  return parts.join(' · ');
}

const uuid = (value: unknown): value is string => typeof value === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
function validItem(item: QueueItem) {
  if (!item || !uuid(item.id) || !text(item.projectId) || !text(item.binding) || !text(item.goal) ||
    item.goal !== item.goal.trim() || item.goal.length > 10000 || typeof item.pipeline !== 'boolean' ||
    typeof item.repair !== 'boolean' || ![item.modelA, item.modelB, item.reviewer].every(text)) return false;
  if (item.status === 'waiting' ? item.taskId !== undefined : !uuid(item.taskId)) return false;
  if (!['waiting','starting','active','uncertain','complete','attention','cancelled'].includes(item.status)) return false;
  if (!item.assignments || Object.keys(item.assignments).length !== 2) return false;
  return [item.assignments.A, item.assignments.B].every(value => value && text(value.agentId) &&
    (value.model === undefined || text(value.model)) && (value.reasoningEffort === undefined || text(value.reasoningEffort)) &&
    Object.keys(value).every(key => ['agentId', 'model', 'reasoningEffort'].includes(key)));
}

// 存储只恢复计划、请求号和已知回执。刷新或复制标签页绝不能恢复继续调用模型的许可。
export function restoreQueue(raw: string | null): QueueState {
  if (!raw) return emptyQueue();
  try {
    const stored = JSON.parse(raw);
    const items: QueueItem[] = stored.items;
    if (!Array.isArray(items) || !items.length || !items.every(validItem) ||
      new Set(items.map(item => item.id)).size !== items.length) return emptyQueue();
    const waiting = items.findIndex(item => item.status === 'waiting');
    const live = items.filter(item => !ended(item) && item.status !== 'waiting');
    if (live.length > 1 || (waiting >= 0 && items.slice(waiting).some(item => item.status !== 'waiting')) ||
      (live.length && items.slice(items.indexOf(live[0]) + 1).some(item => item.status !== 'waiting'))) return emptyQueue();
    if (items.every(ended)) return {items, mode: 'done'};
    if (live[0]?.status === 'starting') live[0].status = 'uncertain';
    if (stored.mode === 'draft' && items.every(item => item.status === 'waiting')) return {items, mode: 'draft'};
    return {items, mode: 'paused', message: live[0]?.status === 'uncertain'
      ? '上次执行状态未确认。请先核对，工作台不会重复提交。'
      : '页面已重新打开。只查看当前执行进度，剩余任务需重新确认。'};
  } catch { return emptyQueue(); }
}
