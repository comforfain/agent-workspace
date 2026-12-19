import {api} from './api.ts';
import {manualStartModels, validRequestId} from './manual-request.ts';
import type {Task} from './task-history.ts';
import type {WorkMode} from './task-flow.tsx';
import type {Competition} from '../server/competition-store.ts';
import type {PairRun} from '../shared/pair.ts';

export type ManualBase = {branch: string; baseCommit: string};
export type LaunchStep = 'saving' | 'preparing' | 'starting';
export type ManualPlan = {
  projectId: string;
  requestId: string;
  payload: Pick<Task, 'title' | 'goal' | 'acceptance'>;
  expectedBase: ManualBase;
  mode: WorkMode;
};
type Receipt = {competition?: Competition; pair?: PairRun};
type Outcome = {task: Task; receipt?: Receipt; issue?: string};

// 只接受当前分工的确认按钮发出的参数。未准备好、跨分工或误触时，不创建任务。
function launchBody(mode: WorkMode, body: unknown) {
  manualStartModels(mode, body);
  return {...body as object, expectedHandoffRevision: 0};
}

export async function launchManual(plan: ManualPlan, action: {saveOnly: true} | {start: unknown},
  progress: (step: LaunchStep, task?: Task) => void, post = api): Promise<Outcome> {
  const {projectId, requestId, payload, expectedBase, mode} = plan;
  const body = 'start' in action ? launchBody(mode, action.start) : undefined;
  if (!validRequestId(requestId)) throw new Error('缺少有效的保存编号，请返回核对需求。');
  if (!expectedBase?.branch || !expectedBase.baseCommit) throw new Error('请重新检查项目版本。');
  const sameRequest = (task: Task) => task.projectId === projectId && task.baseCommit === expectedBase.baseCommit &&
    task.goal === payload.goal.trim() && task.title === payload.title.trim() &&
    task.acceptance === payload.acceptance.trim();
  progress('saving');
  let task: Task & {replayed?: boolean};
  const missing = '没有收到保存结果。工作台会核对原任务，不会自动重试。';
  try {
    task = await post<typeof task>('/projects/' + encodeURIComponent(projectId) + '/tasks',
      {...payload, expectedBase, requestId}, AbortSignal.timeout(60000));
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new Error(missing);
    }
    throw error;
  }
  if (!task?.id || !sameRequest(task)) throw new Error(missing);
  // 同号重放只能找回任务。旧任务可能已有其他操作，本次确认不授权启动它。
  if (task.replayed === true) return {task, issue:'已找回上次保存的任务。请打开原任务查看进度，工作台没有再次启动助手。'};
  if (task.status !== 'awaiting_approval' || task.handoffs?.length !== 0) throw new Error(missing);
  if (!body) return {task};

  // 一旦拿到任务编号，后续任何一步中断都回到这一条任务，绝不重发创建或启动请求。
  const path = '/tasks/' + encodeURIComponent(task.id);
  let starting = false;
  try {
    progress('preparing', task);
    const ready = await post<Task>(path + '/approve', {});
    if (ready?.id !== task.id || !sameRequest(ready) || ready.handoffs?.length !== 0 || ready.status !== 'ready' ||
      ready.workspaces?.length !== 2 || !['A', 'B'].every(slot => ready.workspaces.some(item => item.slot === slot))) {
      throw new Error('任务内容或副本状态有变化，请打开原任务核对。');
    }
    progress('starting', task);
    starting = true;
    const compare = mode === 'compare';
    const receipt = await post<Receipt>(path + (compare ? '/competition' : '/pair'), body);
    const run = compare ? receipt?.competition : receipt?.pair;
    if (!run?.id || run.taskId !== task.id) throw new Error('没有收到这次启动的完整结果。');
    return {task, receipt};
  } catch (error) {
    const detail = error instanceof Error && !(error instanceof TypeError || error instanceof SyntaxError) ? error.message : '';
    const note = starting ? '请查看原任务的启动结果，工作台不会自动重试。' : '任务已保存，助手还没启动。';
    return {task, issue: note + detail};
  }
}
