import {pairStages} from '../shared/pair.ts';
import {manualStages, stages, statuses, type HistoryItem} from './task-history.ts';

export type Listed = HistoryItem & {projectId:string};

const reserved = new Set(['new','list','preview-demo','web-draft','.','..']);

function validDate(value:unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):|$)/.test(value) ||
    !Number.isFinite(Date.parse(value))) return false;
  // Date.parse 会把 2 月 30 日自动移到下个月。只核对本地日历部分，保留时区偏移。
  const day = value.slice(0,10);
  return new Date(day).toISOString().startsWith(day);
}

function known(labels:Record<string,string>, value:unknown) {
  return typeof value === 'string' && Object.hasOwn(labels,value);
}

function valid(value:unknown, projectId:string):value is Listed {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const {id,projectId:owner,title,goal,createdAt,status,pairStage,manualStage,automatic} = value as Partial<Listed>;
  return !!projectId && owner === projectId && typeof id === 'string' && /^[\p{L}\p{N}_.-]+$/u.test(id) &&
    !reserved.has(id) && typeof title === 'string' && !!title.trim() && typeof goal === 'string' && !!goal.trim() &&
    validDate(createdAt) && known(statuses,status) &&
    (pairStage === undefined || known(pairStages,pairStage)) &&
    (manualStage === undefined || known(manualStages,manualStage)) &&
    (automatic === undefined || (!!automatic && known(stages,automatic.stage) &&
      (automatic.resuming === undefined || automatic.resuming === 'pair' || automatic.resuming === 'fusion')));
}

// 列表、搜索与完成通知使用的字段必须吻合。无需复制或序列化副本、交接等完整记录。
function sameRow(a:Listed,b:Listed) {
  return a.title === b.title && a.goal === b.goal && a.createdAt === b.createdAt && a.status === b.status &&
    a.pairStage === b.pairStage && a.manualStage === b.manualStage && a.outcome === b.outcome &&
    a.automatic?.stage === b.automatic?.stage && a.automatic?.resuming === b.automatic?.resuming;
}

// 首页跨项目汇总时还要识别已被单个项目判为冲突的编号，避免从另一个项目重新显示它。
export function indexListedTasks(value:unknown, projectId:string) {
  const rows = new Map<string,Listed | null>();
  if (!Array.isArray(value)) return {rows,incomplete:true};
  let incomplete = false;
  for (const task of value) {
    if (!valid(task,projectId)) { incomplete = true; continue; }
    const previous = rows.get(task.id);
    if (previous === undefined) rows.set(task.id,task);
    else {
      incomplete = true;
      // 冲突后保留占位，第三条同编号记录也不能让未核实的状态重新出现。
      if (previous && !sameRow(previous,task)) rows.set(task.id,null);
    }
  }
  return {rows,incomplete};
}

export function listedTasks(value:unknown, projectId:string):{tasks:Listed[]; incomplete:boolean} {
  const {rows,incomplete} = indexListedTasks(value,projectId);
  return {tasks:[...rows.values()].filter(task => task !== null),incomplete};
}
