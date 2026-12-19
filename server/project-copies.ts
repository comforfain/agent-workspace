import {createHash} from 'node:crypto'
import type {CopyGroup, CopyInventory, CopyResult} from '../shared/project-copies.ts'
import {inspectCopy} from './copy-inspection.ts'
import {httpError} from './http-input.ts'
import type {ProjectOpener} from './project-location.ts'
import type {Project, Store} from './store.ts'

export type Copy = ReturnType<Store['projectCopies']>[number]
type Options = {
  store:Store; dataDir:string; desktopRoot?:string; openFolder?:ProjectOpener
  busy:(taskId:string)=>boolean
}

// 检查请求只引用清单中的记录。登记、路径、会话绑定变化后，旧页面必须重新读取。
function keyOf(copy:Copy) {
  return createHash('sha256').update(JSON.stringify(copy)).digest('hex')
}

export function copyInventory(store:Store, project:Project):CopyInventory {
  const {tasks,copies} = store.projectBindings(project.id)
  const groups = new Map<string,CopyGroup>()
  for (const {id,title,createdAt,status} of tasks) groups.set(id,{id,title,createdAt,status,copies:[]})
  for (const copy of copies) {
    const {taskId,slot,path,branch,iteration,sessionId} = copy
    groups.get(taskId)?.copies.push({key:keyOf(copy),slot,path,branch,iteration,hasSession:!!sessionId})
  }
  return {path:project.path,groups:[...groups.values()]}
}

export function selectedCopy(store:Store,project:Project,body:unknown) {
  const {taskId,key} = body as {taskId?:unknown;key?:unknown}
  if (typeof taskId !== 'string' || !taskId || taskId.length > 80 || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
    throw httpError(400,'请从当前项目的副本列表中选择。')
  }
  const copy = store.projectCopies(project.id,taskId).find(row=>keyOf(row) === key)
  if (!copy || store.getProject(project.id)?.path !== project.path) {
    throw httpError(409,'项目或副本登记已变化，请刷新副本列表。')
  }
  return copy
}

export async function checkProjectCopy(project:Project, body:unknown, options:Options, signal:AbortSignal,
  open:boolean):Promise<CopyResult|{ok:true}> {
  const {store,openFolder,busy} = options
  signal.throwIfAborted()
  const copy = selectedCopy(store,project,body)
  const {taskId} = copy
  if (busy(taskId)) return {state:'busy'}
  const result = await inspectCopy(project.path,copy,options,signal)
  signal.throwIfAborted()
  selectedCopy(store,project,body)
  if (busy(taskId)) return {state:'busy'}
  if (!open || (result.state !== 'clean' && result.state !== 'modified')) return result
  if (!openFolder) throw httpError(409,'当前系统无法直接打开文件夹，请复制路径后手动打开。')
  await openFolder(copy.path)
  return {ok:true}
}
