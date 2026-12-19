import {modelBlocked, supportsRole, type AgentSelection} from '../shared/agents.ts';
import type {AutomaticAssignments} from '../shared/automatic-plan.ts';
import type {AutomaticStage, AutomaticStatus} from '../shared/automatic.ts';
import {api, type Workspace} from './api.ts';
import {modelLabel} from './agent-label.ts';
import type {QueueItem} from './task-queue.ts';

export class QueueRejected extends Error {}
export class QueueMismatch extends Error {}

type Directory = Pick<Workspace, 'projects' | 'agents' | 'defaultAgentId'>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function queueBinding(workspace: Directory, projectId: string, assignments: AutomaticAssignments) {
  const project = workspace.projects.find(item => item.id === projectId);
  const reviewer = workspace.agents.find(item => item.id === workspace.defaultAgentId);
  // 自动点评始终用默认模型，不能用 A 或 B 的手选型号替代。
  if (!project?.path || !reviewer || !supportsRole(reviewer, 'readOnly') || modelBlocked(reviewer)) return;
  function writer(selection: AgentSelection) {
    const agent = workspace.agents.find(item => item.id === selection?.agentId);
    if (!agent || !supportsRole(agent, 'write') || modelBlocked(agent, selection.model)) return;
    // 与 AgentRegistry.write 保持一致。显式选了型号时，不继承工作台默认的推理档位。
    if (selection.model === undefined && selection.reasoningEffort === undefined) {
      return [agent.id, agent.version, agent.defaultModel?.model, agent.defaultModel?.reasoningEffort];
    }
    const option = agent.models.find(item => item.model === selection.model);
    if (!option || (selection.reasoningEffort !== undefined && !option.efforts.includes(selection.reasoningEffort))) return;
    return [agent.id, agent.version, option.model, selection.reasoningEffort];
  }
  const a = writer(assignments.A);
  const b = writer(assignments.B);
  if (!a || !b) return;
  return JSON.stringify([project.id, project.path, a, b,
    [reviewer.id, reviewer.version, reviewer.defaultModel?.model, reviewer.defaultModel?.reasoningEffort]]);
}

// 与 server/automatic.ts 的 taskKey 同步。启动回执丢失时，只读取同一任务，不再提交需求。
export async function expectedTaskId(projectId: string, requestId: string): Promise<string> {
  if (!projectId || !uuid.test(requestId)) throw new QueueMismatch('项目或请求编号无效，请重新加入队列。');
  const data = new TextEncoder().encode(JSON.stringify([projectId, requestId]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), '8' + hex.slice(13, 16),
    'a' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
}

export async function checkBinding(item: QueueItem, signal?: AbortSignal): Promise<void> {
  const state = await api<Directory>('/state', undefined, signal);
  // 刷新恢复的展示文字也要和本次将要使用的模型、档位一致。
  const label = (value: AgentSelection) => modelLabel({agent: state.agents.find(agent => agent.id === value.agentId), value});
  if (!item.binding || queueBinding(state, item.projectId, item.assignments) !== item.binding ||
      item.modelA !== label(item.assignments.A) || item.modelB !== label(item.assignments.B) ||
      item.reviewer !== label({agentId: state.defaultAgentId})) {
    throw new QueueMismatch('这项需求还没提交。项目或模型已不可用，或配置有变化，请核对后重新加入队列。');
  }
}

export async function submitQueued(item: QueueItem): Promise<void> {
  if (!item.taskId || !uuid.test(item.taskId) || !uuid.test(item.id)) {
    throw new QueueRejected('缺少预期的任务编号，未启动。');
  }
  await submitAutomatic(item, item.taskId);
}

type AutomaticInput = Pick<QueueItem, 'projectId' | 'id' | 'goal' | 'assignments' | 'repair' | 'pipeline'>;

// 直接启动和队列使用同一份确认内容，只有本次请求对应的任务编号才算有效回执。
export async function submitAutomatic(item: AutomaticInput, expected: string) {
  // 此处需区分明确拒绝与启动结果未知。断网、超时或无效回执不能当成未启动。
  const response = await fetch('/api/projects/' + encodeURIComponent(item.projectId) + '/automatic', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, redirect: 'error', signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({
      requestId: item.id, goal: item.goal, assignments: item.assignments, confirmWorkspaces: true,
      confirmWrite: true, confirmCheck: true, confirmAdvice: true, confirmRepair: item.repair,
      ...(item.pipeline && {confirmPipeline: true}),
    }),
  });
  const data = await response.json().catch(() => null);
  if ([400, 403, 404, 409, 413].includes(response.status)) {
    const reason = [data?.message, data?.error?.message, data?.error].find(value => typeof value === 'string' && value);
    throw new QueueRejected(reason || '工作台拒绝了启动请求，请检查项目和模型。');
  }
  if (![200, 202].includes(response.status) || data?.taskId !== expected) {
    throw new Error('无法确认启动结果，请核对本次请求。');
  }
}

export async function lookupAutomatic(projectId: string, requestId: string, signal: AbortSignal): Promise<string | null> {
  const expected = await expectedTaskId(projectId, requestId);
  signal.throwIfAborted();
  const response = await fetch('/api/projects/' + encodeURIComponent(projectId) + '/automatic-requests/' + requestId,
    {cache: 'no-store', redirect: 'error', signal});
  if (response.status !== 200) throw new Error('无法核对上次提交。');
  const data = await response.json();
  // 只有明确的空结果才允许再次确认启动。旧服务的 404 或错误编号都不能当成空结果。
  if (data?.taskId !== expected && data?.taskId !== null) throw new Error('任务编号与上次提交不符。');
  return data.taskId;
}

type TaskResult = {id: string; projectId: string; goal: string; automatic?: AutomaticStatus};
const stages: AutomaticStage[] = ['preparing', 'implementing', 'checking', 'repairing', 'rechecking', 'advising',
  'fusing', 'recommending', 'optimizing', 'stopping', 'complete', 'attention', 'cancelled'];

export async function readQueued(item: QueueItem, signal?: AbortSignal): Promise<AutomaticStage> {
  if (!item.taskId || item.taskId !== await expectedTaskId(item.projectId, item.id)) {
    throw new QueueMismatch('队列中的任务编号与原请求不符。');
  }
  const data = await api<TaskResult>('/tasks/' + encodeURIComponent(item.taskId), undefined, signal);
  const status = data?.automatic;
  if (data?.id !== item.taskId || data.projectId !== item.projectId || data.goal !== item.goal) {
    throw new QueueMismatch('读取到的项目或需求与队列不符，请查看原任务。');
  }
  // 自动状态仅保存在服务进程中。重启后的 ready、同任务的另一次续跑都不是原流程成功。
  if (!status || !stages.includes(status.stage) || status.resuming !== undefined ||
      (status.pipeline ?? false) !== item.pipeline ||
      (!item.pipeline && ['fusing', 'recommending', 'optimizing'].includes(status.stage)) ||
      (!item.repair && (status.repairSlots?.length || ['repairing', 'rechecking'].includes(status.stage)))) {
    throw new QueueMismatch('无法核对原自动协作进度，请查看任务详情。');
  }
  return status.stage;
}
