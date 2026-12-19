import {inProgress, type AutomaticStatus} from '../shared/automatic.ts';
import {pairActive, pairAttempt, type PairRun} from '../shared/pair.ts';
import type {Competition} from '../server/competition-store.ts';

export type NoticeTask = {
  id: string; projectId: string; title: string; goal: string; automatic?: AutomaticStatus;
};
export type TaskWatch = {
  projectId: string; taskId: string; title: string;
  kind: 'automatic' | 'pair' | 'fusion' | 'collaboration' | 'queue'; runId: string;
  attempt?: number; mode?: 'solo';
};
export type PairSummary = Pick<PairRun, 'id' | 'taskId' | 'mode' | 'stage' | 'finishedAt'> & {attempt: number};
type Result = 'complete' | 'attention' | 'cancelled';
export type TaskNotice = TaskWatch & {result: Result; at: number; read: boolean};
export type NoticeBook = {active: TaskWatch[]; items: TaskNotice[]};
export type Sample = {watch: TaskWatch; result?: Result};

export function taskName(task: Pick<NoticeTask, 'title' | 'goal'>) {
  const lead = task.title.split('｜')[0].trim();
  return lead && task.goal.startsWith(task.title) ? lead : task.title;
}

const identity = (task: NoticeTask) => ({
  projectId: task.projectId, taskId: task.id,
  title: Array.from(taskName(task)).slice(0, 64).join('') || '协作任务',
});

export function automaticSample(task: NoticeTask): Sample | undefined {
  const status = task.automatic;
  if (!status) return;
  // 同一个任务可以从 A/B 或已有 C 续跑。工作区 ready 和中间各版完成都不代表整轮结束。
  const watch: TaskWatch = {...identity(task), kind: 'automatic', runId: status.resuming ?? 'initial'};
  const result = status.stage;
  if (result === 'complete' || result === 'attention' || result === 'cancelled') return {watch, result};
  if (inProgress(status)) return {watch};
}

export function manualSample(task: Pick<TaskWatch, 'taskId' | 'title' | 'projectId'>, record?: Competition | null): Sample | undefined {
  if (!record || record.taskId !== task.taskId) return;
  // C 有独立的执行编号。复验 C 时 A/B 早已结束，不能用它们的结束时间触发通知。
  const run = record.fusion ?? record;
  if (!run.id) return;
  const watch: TaskWatch = {projectId: task.projectId, taskId: task.taskId, title: task.title,
    kind: record.fusion ? 'fusion' : 'pair', runId: run.id};
  if (['running', 'cancelling', 'verifying'].includes(run.status)) return run.finishedAt ? undefined : {watch};
  if (!run.finishedAt) return;
  switch (run.status) {
    case 'succeeded': return {watch, result: 'complete'};
    case 'cancelled': return {watch, result: 'cancelled'};
    case 'partial':
    case 'failed':
    case 'interrupted': return {watch, result: 'attention'};
  }
}

const validAttempt = (value?: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function collaborationSample(task: Pick<TaskWatch, 'taskId' | 'title' | 'projectId'> &
  Partial<Pick<TaskWatch, 'runId' | 'mode'>>, run?: PairSummary | null): Sample | undefined {
  if (!run?.id || run.taskId !== task.taskId || !validAttempt(run.attempt)) return;
  // 旧通知中的 pair 表示两人各做一版。单人和双人共用进度查询，同一次执行不能中途切换模式。
  if ((run.mode !== undefined && run.mode !== 'solo') || (task.runId === run.id && task.mode !== run.mode)) return;
  if (run.mode === 'solo' && ['reviewing', 'repairing', 'rechecking', 'passed'].includes(run.stage)) return;
  if (run.mode !== 'solo' && run.stage === 'written') return;
  const watch: TaskWatch = {projectId: task.projectId, taskId: task.taskId, title: task.title,
    kind: 'collaboration', runId: run.id, attempt: run.attempt, ...(run.mode && {mode: run.mode})};
  if (pairActive(run.stage)) return run.finishedAt ? undefined : {watch};
  if (!run.finishedAt) return;
  switch (run.stage) {
    case 'written':
    case 'passed': return {watch, result: 'complete'};
    case 'cancelled': return {watch, result: 'cancelled'};
    case 'attention':
    case 'failed':
    case 'interrupted': return {watch, result: 'attention'};
  }
}

export function competitionSample(task: NoticeTask, record?: Competition | null, pair?: PairRun | null) {
  if (inProgress(task.automatic)) return;
  if (pair && !record) return collaborationSample(identity(task), {...pair, attempt: pairAttempt(pair)});
  return manualSample(identity(task), record);
}

export const sameTask = (a: TaskWatch, b: TaskWatch) => a.taskId === b.taskId && a.projectId === b.projectId;
export const sameRun = (a: TaskWatch, b: TaskWatch) => sameTask(a, b) && a.kind === b.kind &&
  a.mode === b.mode && a.runId === b.runId && a.attempt === b.attempt;
const limit = 40;

export function observe(book: NoticeBook, sample: Sample, at: number, read: boolean): NoticeBook {
  const {watch, result} = sample;
  const active = book.active.find(item => sameTask(item, watch));
  const previous = book.items.find(item => sameTask(item, watch));
  if (!result) {
    if ((active && sameRun(active, watch)) || (previous && sameRun(previous, watch))) return book;
    // 避免自动协作的中间结果和晚到的列表响应反复覆盖新阶段。
    if (active?.kind === 'automatic' && watch.kind !== 'automatic') return book;
    const latest = active ?? previous;
    if (latest?.kind === 'collaboration' && watch.kind === 'collaboration' &&
        (watch.attempt ?? 0) <= (latest.attempt ?? 0)) return book;
    if (latest?.kind === 'automatic' && watch.kind === 'automatic') {
      const order = ['initial', 'pair', 'fusion'];
      if (order.indexOf(watch.runId) < order.indexOf(latest.runId)) return book;
    }
    return {active: [...book.active.filter(item => !sameTask(item, watch)), watch],
      items: previous ? book.items.filter(item => item !== previous) : book.items};
  }
  // 首次看到的历史终态不提示。只认当前正在跟踪的执行，迟到的上一轮回执无效。
  if (!active || !sameRun(active, watch)) return book;
  const notice = {...watch, result, at, read};
  return {active: book.active.filter(item => item !== active),
    items: [notice, ...book.items.filter(item => !sameTask(item, watch))].slice(0, limit)};
}

export function markRead(book: NoticeBook, taskId?: string): NoticeBook {
  const unread = (item: TaskNotice) => !item.read && (!taskId || item.taskId === taskId);
  if (!book.items.some(unread)) return book;
  return {...book, items: book.items.map(item => unread(item) ? {...item, read: true} : item)};
}

// 仅恢复本标签页的任务编号、短标题和状态，绝不把需求、消息、文件或命令写入通知。
export function restoreBook(raw: string | null): NoticeBook {
  const empty: NoticeBook = {active: [], items: []};
  if (!raw) return empty;
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value?.active) || !Array.isArray(value?.items)) return empty;
    const valid = (x: TaskWatch) => x && [x.taskId, x.projectId, x.runId].every(id =>
      typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) && typeof x.title === 'string' && x.title.length <= 128 &&
      (x.mode === undefined || (x.kind === 'collaboration' && x.mode === 'solo')) &&
      (x.kind === 'pair' || x.kind === 'fusion' || (x.kind === 'collaboration' && validAttempt(x.attempt)) ||
        (x.kind === 'automatic' && ['initial','pair','fusion'].includes(x.runId)));
    const brief = ({projectId, taskId, runId, kind, title, attempt, mode}: TaskWatch) => ({
      projectId, taskId, runId, kind, title, ...(kind === 'collaboration' ? {attempt} : {}), ...(mode && {mode}),
    });
    const active: TaskWatch[] = [];
    const items: TaskNotice[] = [];
    const seen = new Set<string>();
    for (const x of value.active.slice(0, limit)) {
      if (!valid(x) || seen.has(x.taskId)) continue;
      active.push(brief(x));
      seen.add(x.taskId);
    }
    for (const x of value.items.slice(0, limit)) {
      const summary = x?.kind === 'queue' && x.taskId === 'task-queue' && valid({...x, kind: 'pair'});
      if ((!summary && !valid(x)) || seen.has(x.taskId) || typeof x.read !== 'boolean' || !Number.isSafeInteger(x.at) ||
          x.at < 0 || x.at > 8.64e15 || !['complete', 'attention', 'cancelled'].includes(x.result)) continue;
      items.push({...brief(x), read: x.read, result: x.result, at: x.at});
      seen.add(x.taskId);
    }
    return {active, items};
  } catch { return empty; }
}
