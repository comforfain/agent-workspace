import {useEffect, useReducer, useRef, useState} from 'react';
import {historyNextStep, historyState, type HistoryGroup} from './task-history.ts';
import {indexListedTasks} from './listed-tasks.ts';
import {historyCounts, type HistoryFilter} from './project-history.ts';
import {api, type Project} from './api.ts';
import {taskName} from './task-notices.ts';

export type HomeTask = {
  id:string; project:Project; title:string; status:string; group:HistoryGroup; createdAt:string; nextStep?:string;
};
type Recent = {tasks:HomeTask[]; failed:number; failedProjects:Project[]};
type ReadTasks = (path:string, body:undefined, signal:AbortSignal) => Promise<{tasks:unknown}>;

function recentFirst(a:HomeTask, b:HomeTask) {
  return Number(b.group === 'running') - Number(a.group === 'running') ||
    b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

export const homePageSize = 3;
export function homeRows(tasks:readonly HomeTask[],filter:HistoryFilter,limit:number) {
  const counts = historyCounts();
  counts.all = tasks.length;
  const rows:HomeTask[] = [];
  for (const item of tasks) {
    const {group} = item;
    counts[group]++;
    if (rows.length < limit && (filter === 'all' || group === filter)) rows.push(item);
  }
  return {counts,rows,remaining:Math.max(0,counts[filter]-rows.length)};
}

// 先按全部项目汇总，再筛选和分页。只保存显示用的摘要，不缓存需求原文、交接或文件。
export async function loadHomeTasks(projects:readonly Project[], signal:AbortSignal,
  request:ReadTasks = api<{tasks:unknown}>):Promise<Recent> {
  const unique = new Map(projects.map(p => [p.id,p]));
  const pending = unique.values();
  const tasks = new Map<string, HomeTask | null>();
  const failures = new Set<Project>();
  async function read() {
    for (;;) {
      signal.throwIfAborted();
      const next = pending.next();
      if (next.done) return;
      const project = next.value;
      try {
        const timeout = AbortSignal.any([signal,AbortSignal.timeout(8000)]);
        const result = await request('/projects/' + encodeURIComponent(project.id) + '/tasks', undefined, timeout);
        timeout.throwIfAborted();
        const list = indexListedTasks(result?.tasks,project.id);
        if (list.incomplete) failures.add(project);
        for (const [id,task] of list.rows) {
          // 详情只按编号打开。多个项目声称拥有同一任务时，不能按响应先后猜测归属。
          const previous = tasks.get(id);
          if (!task || previous !== undefined) {
            if (previous) failures.add(previous.project);
            failures.add(project);
            tasks.set(id,null);
            continue;
          }
          // 与项目任务列表复用同一次判断，避免筛选数量和行内提示各读一份状态。
          const [group,status] = historyState(task);
          tasks.set(id,{id, project, title:taskName(task), group, status, nextStep:historyNextStep(task),
            createdAt:new Date(task.createdAt).toISOString()});
        }
      } catch {
        signal.throwIfAborted();
        failures.add(project);
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(3,unique.size)},read));
  signal.throwIfAborted();
  const failedProjects = [...unique.values()].filter(project => failures.has(project));
  return {tasks:[...tasks.values()].filter(item => item !== null).sort(recentFirst),failed:failedProjects.length,failedProjects};
}

export function useHomeTasks(projects:readonly Project[]):{
  tasks:HomeTask[]; loading:boolean; failed:number; failedProjects?:Project[]; retry:()=>void;
} {
  // /state 每次更新都会重建项目对象。只有实际名单变化才重新读取，避免会话刷新造成重复请求。
  const key = JSON.stringify(projects.map(({id,name,path}) => [id,name,path]));
  const list = useRef(projects);
  list.current = projects;
  const [revision,retry] = useReducer((n:number) => n + 1,0);
  const [result,setResult] = useState<Recent & {key:string; revision:number}>();
  useEffect(() => {
    const targets = list.current;
    if (!targets.length) return;
    const controller = new AbortController();
    let running = false;
    let timer:number | undefined;
    let again = false;
    let lastRead = 0;
    function schedule() {
      if (document.visibilityState === 'hidden') return;
      if (running) { again = true; return; }
      // 队列可能在很短时间内推送多次状态变化。合并通知，不做定时轮询。
      if (timer === undefined) timer = window.setTimeout(refresh,Math.max(250,lastRead + 3000 - Date.now()));
    }
    async function refresh() {
      timer = undefined;
      lastRead = Date.now();
      running = true;
      try {
        const value = await loadHomeTasks(targets,controller.signal);
        if (!controller.signal.aborted) setResult({...value,key,revision});
      } catch {
        if (!controller.signal.aborted) {
          const failedProjects = [...new Map(targets.map(project => [project.id,project])).values()];
          setResult({tasks:[],failed:failedProjects.length,failedProjects,key,revision});
        }
      } finally {
        running = false;
        if (again && !controller.signal.aborted) { again = false; schedule(); }
      }
    }
    void refresh();
    window.addEventListener('focus',schedule);
    document.addEventListener('visibilitychange',schedule);
    window.addEventListener('workspace-state',schedule);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('focus',schedule);
      document.removeEventListener('visibilitychange',schedule);
      window.removeEventListener('workspace-state',schedule);
    };
  },[key,revision]);
  const loading = !!projects.length && (result?.key !== key || result.revision !== revision);
  // 名单变化时不短暂显示上一个项目集合的入口或旧计数。
  const tasks = result?.key === key ? result.tasks : [];
  const failedProjects = loading || !projects.length ? [] : result?.failedProjects ?? [];
  return {tasks,loading,failed:failedProjects.length,failedProjects,retry};
}
