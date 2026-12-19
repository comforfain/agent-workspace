import type {Task as StoredTask, TaskStatus} from '../server/task-store.ts';
import {inProgress, type AutomaticStage, type AutomaticStatus} from '../shared/automatic.ts';
import {pairActive, pairStages, type PairStage} from '../shared/pair.ts';
import {taskOutcomes, type TaskOutcome} from '../shared/task-outcome.ts';

// 首页、项目任务列表和执行进度共用阶段名称，避免同一任务出现不同的提示。
export const stages: Record<AutomaticStage, string> = {
  preparing: '准备工作区', implementing: '制作两版网页', checking: '检查页面',
  repairing: '修复问题', rechecking: '复验页面', advising: 'AI 比较代码',
  fusing: '融合方案 C', recommending: '比较三版', optimizing: '优化推荐版',
  stopping: '正在停止', complete: '查看网页效果', attention: '需要查看', cancelled: '已停止',
};

export const statuses: Record<TaskStatus, string> = {
  awaiting_approval: '等你确认', preparing: '正在准备工作区', ready: '查看任务', blocked: '需要处理', interrupted: '准备中断',
};

export type Task = StoredTask & {
  automatic?: AutomaticStatus;
  pairStage?: PairStage;
  manualStage?: keyof typeof manualStages;
  outcome?: TaskOutcome;
};

export const manualStages = {implement: '正在制作两版', fusion: '正在融合方案 C', verify: '正在检查结果', improve: '正在优化网页', merge: '正在核对项目改动'};
export type HistoryItem = Pick<Task, 'id' | 'title' | 'goal' | 'status' | 'createdAt' | 'automatic' | 'pairStage' | 'manualStage' | 'outcome'>;

function validOutcome(value: unknown): value is TaskOutcome | undefined {
  return value === undefined || taskOutcomes.some(item => item === value);
}

export type HistoryGroup = 'running' | 'decision' | 'attention' | 'applied' | 'other';
type Summary = readonly [group:HistoryGroup, status:string, nextStep:string];
const outcomes = {
  merged: ['applied', '已采用到原项目', '在原项目验证常用功能，或查看撤销范围'],
  rolled_back: ['other', '已撤销修改', '查看撤销记录和恢复的版本'],
  interrupted: ['attention', '写入记录待核对', '先核对项目历史，确认是否写入'],
  unavailable: ['attention', '暂时无法核对记录', '检查项目位置，重新核对记录'],
  options: ['decision', '等你对比方案', '对比各版改动和检查结果，再选方案'],
  reviewed: ['decision', '已选版，尚未写入', '写入前先核对将要改动的文件'],
  deferred: ['other', '暂不采用', '回看各版的改动和审查意见'],
  partial: ['attention', '部分方案没做完', '查看各版进度和没做完的原因'],
  failed: ['attention', '方案没做完', '查看失败原因，核对保留的改动'],
  cancelled: ['other', '已停止', '查看停止前的进度和记录'],
  web_adopted: ['other', '已选定网页成品', '查看已选网页和优化记录'],
  web_proposed: ['decision', '等你选定网页', '先试用推荐版，再决定选哪版'],
} as const satisfies Record<TaskOutcome, Summary>;

const progress = (label:string, step='查看当前进度和执行记录'):Summary => ['running', label, step];

const manualSteps:Record<keyof typeof manualStages,string> = {
  implement:'分别查看 A、B 的制作进度', fusion:'查看方案 C 的制作进度', verify:'查看各版的检查进度',
  improve:'查看优化进度，完成后再试用新版', merge:'等待项目核对结果，避免重复操作',
};

export function historyActive(task: HistoryItem) {
  return historySummary(task)[0] === 'running';
}

// 列表文字和筛选必须取自同一条判断。正在复查时先报进度，结束后再显示采用记录。
function historySummary(task:HistoryItem):Summary {
  const {manualStage, pairStage, automatic, status, outcome} = task;
  if (manualStage) return progress(manualStages[manualStage],manualSteps[manualStage]);
  if (pairStage && pairActive(pairStage)) {
    if (pairStage === 'cancelling') return progress(pairStages[pairStage],'等待助手停下，稍后核对保留的文件');
    return progress(pairStages[pairStage],pairStage === 'reviewing' || pairStage === 'rechecking'
      ? '查看复核进度，等 B 给出意见' : '查看副本修改进度，完成后再验收');
  }
  if (automatic && inProgress(automatic)) {
    const stage = automatic.stage;
    if (stage === 'implementing') return progress(stages[stage],manualSteps.implement);
    if (stage === 'fusing') return progress(stages[stage],manualSteps.fusion);
    if (stage === 'optimizing') return progress(stages[stage],manualSteps.improve);
    if (stage === 'checking' || stage === 'rechecking') return progress(stages[stage],manualSteps.verify);
    return progress(stages[stage]);
  }
  if (status === 'preparing') return progress(statuses.preparing,'等待副本就绪，再检查项目文件');
  if (status === 'awaiting_approval') return ['attention', statuses[status], '核对任务要求和项目位置，再确认'];
  if (status !== 'ready') return ['attention', statuses[status], '查看准备工作区时遇到的问题'];
  if (!validOutcome(outcome)) return outcomes.unavailable;
  if (outcome && ['merged','rolled_back','interrupted','unavailable'].includes(outcome)) return outcomes[outcome];
  if (pairStage === 'passed') return ['decision', 'B 已检查，等你决定', '先验收改动，再决定是否采用'];
  if (pairStage === 'written') return ['decision', '已改副本，等你决定', '核对副本的检查结果，再验收'];
  if (pairStage === 'cancelled') return outcomes.cancelled;
  if (pairStage === 'failed') return ['attention', pairStages.failed, '查看失败原因，核对保留的改动'];
  if (pairStage === 'attention') return ['attention', pairStages.attention, '查看检查意见，核实问题后再决定'];
  if (pairStage) return ['attention', pairStages[pairStage], '核对已保留的改动和中断原因'];
  // 用户可在自动推荐失败后手动选定网页。正式选择优先于服务进程里残留的提示。
  if (outcome === 'web_adopted') return outcomes[outcome];
  // 自动协作结束后还能手动融合 C。具体的失败范围比旧的笼统提醒更有用。
  if (automatic?.stage !== 'cancelled' && (outcome === 'partial' || outcome === 'failed')) return outcomes[outcome];
  if (automatic?.stage === 'attention') return ['attention', stages.attention, '查看协作提醒和各版检查结果'];
  if (outcome === 'web_proposed') return outcomes[outcome];
  if (automatic?.stage === 'cancelled') return outcomes.cancelled;
  if (automatic?.stage === 'complete' && (!outcome || outcome === 'options')) {
    return ['decision', stages.complete, '试用网页，核对页面和操作效果'];
  }
  return outcome ? outcomes[outcome] : ['other', statuses.ready, '查看任务要求和工作区准备情况'];
}

export function historyState(task:HistoryItem):readonly [HistoryGroup,string] {
  const [group,status] = historySummary(task);
  return [group,status];
}

export function historyNextStep(task:HistoryItem) {
  return historySummary(task)[2];
}

export function taskStatus(task: HistoryItem) {
  return historySummary(task)[1];
}
