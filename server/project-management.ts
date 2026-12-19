import type {FastifyInstance, FastifyRequest} from 'fastify'
import type {Store} from './store.ts'
import type {Scheduler} from './scheduler.ts'
import {httpError} from './http-input.ts'
import {createProjectList} from './project-list.ts'
import {projectLocation, projectSize, type ProjectOpener} from './project-location.ts'
import {relinkProject} from './project-relink.ts'
import {checkProjectCopy, copyInventory} from './project-copies.ts'
import {copyAction,copyActions} from './copy-actions.ts'

type Route = {Params:{id:string}}
type Options = {
  store: Store; scheduler: Scheduler; dataDir?: string; desktopRoot?: string
  openFolder?: ProjectOpener; stateChanged: () => void; active: (taskId:string) => boolean
}

export function registerProjectManagement(app:FastifyInstance, options:Options) {
  const {store, scheduler, openFolder, stateChanged} = options
  const list = createProjectList(options.dataDir)
  const scans = new Set<string>()
  const closing = new AbortController()
  app.addHook('preClose',async()=>{closing.abort()})

  function projectById(id:string) {
    const project = store.getProject(id)
    if (!project) throw httpError(404,'找不到这个项目，请刷新项目列表。')
    return project
  }
  function localProject(request:FastifyRequest<Route>) {
    if (request.headers.origin !== 'http://' + request.headers.host) throw httpError(403,'请在本机工作台管理项目。')
    return projectById(request.params.id)
  }
  // 客户端路径只用来检查页面是否过期，打开和扫描都从已登记的位置开始。
  function checkedProject(request:FastifyRequest<Route>, fieldCount = 1) {
    const project = localProject(request)
    const body = request.body as {path?:unknown} | null
    if (typeof body?.path !== 'string' || Object.keys(body).length !== fieldCount) throw httpError(400,'请核对项目位置。')
    if (project.path !== body.path) throw httpError(409,'项目位置已更新，请重新检查。')
    return project
  }
  function activity(id:string) {
    const {running,sessions,tasks} = store.projectActivity(id)
    const busy = scans.has(id) || running || scheduler.has(id) || tasks.some(task =>
      task.status === 'preparing' || scheduler.has(task.id) || options.active(task.id))
    return {sessions,tasks:tasks.length,busy}
  }
  function requireIdle(id:string) {
    if (activity(id).busy) throw httpError(409,'项目正在使用中，请等待检查、任务或会话结束后再试。')
  }
  // 扫描和修复都能跨多次异步读取。按项目编号在首次读取前占用，直到操作真正结束。
  function beginScan(id:string) {
    if (scans.has(id)) throw httpError(409,'正在检查这个项目，请稍后重试。')
    scans.add(id)
    return {[Symbol.dispose](){scans.delete(id)}}
  }

  app.get<Route>('/api/projects/:id/location',async request => {
    const {id,path} = projectById(request.params.id)
    const location = await projectLocation(path)
    if (projectById(id).path !== path) throw httpError(409,'项目位置已更新，请重新检查。')
    return {path,location,...activity(id)}
  })
  app.post<Route>('/api/projects/:id/open-folder',async request => {
    const project = checkedProject(request)
    if (!openFolder) throw httpError(409,'当前系统无法直接打开文件夹，请复制路径后手动打开。')
    await openFolder(project.path)
    return {ok:true}
  })
  app.get<Route>('/api/projects/:id/copies',async request => copyInventory(store,projectById(request.params.id)))
  for (const action of Object.keys(copyActions) as (keyof typeof copyActions)[]) {
    app.post<Route>('/api/projects/:id/copies/'+action,async (request,reply)=>{
      const project = checkedProject(request,copyActions[action])
      if (!options.dataDir) throw httpError(409,'当前服务未启用任务副本。')
      using scan = beginScan(project.id)
      const disconnected = new AbortController()
      const stop = ()=>disconnected.abort()
      reply.raw.once('close',stop)
      try {
        const value = await copyAction(action,project,request.body,{...options,dataDir:options.dataDir},
          AbortSignal.any([disconnected.signal,closing.signal]))
        if (Buffer.isBuffer(value)) {
          return reply.type('application/zip').header('Content-Disposition','attachment; filename="copy-changes.zip"').send(value)
        }
        return value
      } finally {
        reply.raw.off('close',stop)
      }
    })
  }
  for (const operation of ['size','copies/check','copies/open-folder'] as const) {
    app.post<Route>('/api/projects/:id/'+operation,async (request,reply) => {
      const project = checkedProject(request,operation === 'size' ? 1 : 3)
      const {path,id} = project
      using scan = beginScan(id)
      const disconnected = new AbortController()
      const stop = () => disconnected.abort()
      reply.raw.once('close',stop)
      try {
        const signal = AbortSignal.any([disconnected.signal,closing.signal])
        if (operation === 'size') return await projectSize(path,signal)
        if (!options.dataDir) throw httpError(409,'当前服务未启用任务副本。')
        return await checkProjectCopy(project,request.body,{
          store,dataDir:options.dataDir,desktopRoot:options.desktopRoot,openFolder,
          busy:taskId=>scheduler.has(id) || scheduler.has(taskId) || options.active(taskId) || store.hasRunningSession(id),
        },signal,operation === 'copies/open-folder')
      } finally {
        reply.raw.off('close',stop)
      }
    })
  }
  app.post<Route>('/api/projects/:id/visibility',async request => {
    const {id} = checkedProject(request,3)
    const {removed,confirm} = request.body as {removed?:unknown;confirm?:unknown}
    if (typeof removed !== 'boolean' || confirm !== true) throw httpError(400,'请确认要对项目列表进行的操作。')
    if (removed) requireIdle(id)
    list.setRemoved(id,removed)
    stateChanged()
    return {removed}
  })
  app.post<Route>('/api/projects/:id/relink',async request => {
    const project = localProject(request)
    requireIdle(project.id)
    using scan = beginScan(project.id)
    const updated = await relinkProject(store,scheduler,project,request.body,options)
    stateChanged()
    return updated
  })
  return list
}
