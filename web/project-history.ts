import {historyState, type HistoryGroup, type HistoryItem} from './task-history.ts'

export const historyFilters = [
  ['all','全部'], ['running','进行中'], ['decision','等你决定'], ['attention','待处理'], ['applied','已采用'], ['other','其他'],
] as const
export type HistoryFilter = typeof historyFilters[number][0]

export function historyCounts():Record<HistoryFilter,number> {
  return {all:0,running:0,decision:0,attention:0,applied:0,other:0}
}

export function historyGroup(task:HistoryItem):Exclude<HistoryFilter,'all'> {
  return historyState(task)[0]
}

// 首页和项目列表都在截取首屏前分组。同组保留原顺序，已采用和其他历史记录继续混排。
export function prioritizeTasks<T>(tasks:readonly T[], groupOf:(task:T)=>HistoryGroup) {
  const running:T[] = [], attention:T[] = [], decision:T[] = [], history:T[] = []
  const groups = {running, attention, decision, applied:history, other:history}
  for (const task of tasks) groups[groupOf(task)].push(task)
  // 三条进行中的任务就可能占满首页。每个需要关注的分组先取一条，再接上其余任务。
  const first:T[] = []
  for (const group of [running,attention,decision]) if (group.length) first.push(group.shift()!)
  return first.concat(running, attention, decision, history)
}

export function selectHistory(tasks:readonly HistoryItem[], filter:HistoryFilter, query:string, expanded:boolean, priority=false) {
  const term = query.trim().toLowerCase()
  const counts = historyCounts()
  const running:HistoryItem[] = []
  const rest:HistoryItem[] = []
  for (const task of tasks) {
    if (term && !task.title.toLowerCase().includes(term) && !task.goal.toLowerCase().includes(term)) continue
    const group = historyGroup(task)
    counts.all++
    counts[group]++
    if (filter !== 'all' && filter !== group) continue
    if (group === 'running') running.push(task)
    else rest.push(task)
  }
  // 默认至少留出一条历史记录。用户主动查找时不再折叠命中的任务。
  const prioritize = priority && filter === 'all'
  const extra = prioritize ? Number(counts.attention>0) + Number(counts.decision>0) : 0
  const limit = Math.max(4,running.length + Math.max(1,extra))
  const more = filter === 'all' && !term ? Math.max(0,counts.all-limit) : 0
  const ordered = prioritize ? prioritizeTasks(running.concat(rest),historyGroup) : running.concat(rest)
  const visible = !expanded && more ? ordered.slice(0,limit) : ordered
  return {visible,counts,more}
}
