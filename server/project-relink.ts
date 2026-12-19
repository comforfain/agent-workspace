import {randomUUID} from 'node:crypto'
import {lstat} from 'node:fs/promises'
import {homedir} from 'node:os'
import {dirname, join, relative} from 'node:path'
import {httpError, inputString} from './http-input.ts'
import {hasParentRepository, projectDirectory} from './project-directories.ts'
import {projectLocation} from './project-location.ts'
import type {Scheduler} from './scheduler.ts'
import type {Project, Store} from './store.ts'
import {checkedWorkspace, desktopPlan, git, inspectWorktree, iterationPlan} from './worktrees.ts'

type Roots = {dataDir?:string; desktopRoot?:string; active?:(taskId:string)=>boolean}
type Bindings = ReturnType<Store['projectBindings']>
const conflict = (message:string) => httpError(409,message)

async function entry(path:string) {
  try { return await lstat(path,{bigint:true}) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw conflict('无法核对新位置，请检查访问权限。')
  }
}

async function checkRepository(target:string, tasks:Bindings['tasks']) {
  const marker = await entry(join(target,'.git'))
  if (!marker) {
    if (tasks.length) throw conflict('新位置缺少原项目的 Git 版本记录，请选择包含原有记录的项目根目录。')
    if (await hasParentRepository(target) || (await entry(join(target,'HEAD')) && await entry(join(target,'objects')))) {
      throw conflict('请选择包含项目文件的根目录，避免选择仓库内部的子目录或版本记录目录。')
    }
    return
  }
  if (!marker.isDirectory()) throw conflict('请选择原项目的根目录，不能使用关联的 Git 副本或链接。')
  const root = await git(target,['rev-parse','--show-toplevel']).catch(() => '')
  if (!root || relative(target,root.replace(/\r?\n$/,''))) throw conflict('无法核对 Git 项目根目录，请重新选择。')
  if (!tasks.length) return

  // 历史任务可能基于多个提交。一次只读查询核对所有基础版本，不能只凭相同的文件夹名认定是同一项目。
  const bases = [...new Set(tasks.map(t=>t.baseCommit.toLowerCase()))]
  const missing = () => conflict('新位置的 Git 版本记录与原任务不符。请选回原项目，或将此文件夹单独添加。')
  if (bases.some(id=>!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))) throw missing()
  const result = await git(target,['cat-file','--batch-check=%(objectname) %(objecttype)'],[],{input:bases.join('\n')+'\n'})
    .catch(() => '')
  const lines = result.split(/\r?\n/)
  if (bases.some((id,i)=>lines[i] !== id+' commit')) throw missing()
}

async function checkCopies(target:string, copies:Bindings['copies'], roots:Roots) {
  if (!copies.length) return
  const {dataDir} = roots
  if (!dataDir) throw conflict('无法检查原任务的副本，请在完整工作台中重新检查。')
  const desktopRoot = roots.desktopRoot ?? join(dataDir,'worktrees')
  for (const copy of copies) {
    let matches = false
    try {
      const plan = copy.slot === 'web' ? iterationPlan(desktopRoot,target,copy.id)
        : copy.slot === 'C' ? desktopPlan(desktopRoot,copy.id,target,'C')
        : checkedWorkspace(dataDir,roots.desktopRoot,target,copy.id,{...copy,slot:copy.slot})
      matches = plan.path === copy.path && plan.branch === copy.branch &&
        (await inspectWorktree(target,plan)).head === copy.baseCommit
    } catch { /* 底层 Git 错误或失效路径统一给出恢复建议。 */ }
    if (!matches) throw conflict('原任务的副本或 Git 登记与新位置不匹配。请先恢复原项目位置和副本，或将新位置单独添加。')
  }
}

export async function relinkProject(store:Store, scheduler:Scheduler, project:Project, body:unknown, roots:Roots = {}):Promise<Project> {
  const input = body as {previousPath?:unknown; confirm?:unknown} | null
  if (input?.confirm !== true || typeof input.previousPath !== 'string' || Object.keys(input).length !== 3) {
    throw httpError(400,'请先核对原位置和新位置，确认这是同一个项目。')
  }
  if (input.previousPath !== project.path || store.getProject(project.id)?.path !== project.path) {
    throw conflict('项目位置已变化，请重新检查后再确认。')
  }
  const selected = inputString(body,'path',8192)
  const target = await projectDirectory(selected)
  if (relative(selected,target) || dirname(target) === target || !relative(target,homedir()) ||
    target.split(/[\\/]/).some(part=>/^\.git$/i.test(part))) {
    throw httpError(400,'请选择具体的项目根目录，避免选择整块磁盘、用户主目录、链接或版本记录目录。')
  }
  const bindings = store.projectBindings(project.id)
  const busy = () => bindings.running || bindings.tasks.some(task=>
    task.status === 'preparing' || scheduler.has(task.id) || roots.active?.(task.id))
  if (scheduler.has(project.id) || busy()) throw conflict('项目仍有会话或任务正在执行，请等结束后再修复。')
  const release = scheduler.acquire({taskId:project.id,runId:randomUUID(),kind:'prepare',slots:0,
    paths:[project.path,target,...bindings.copies.map(copy=>copy.path)]})
  try {
    if (await projectLocation(project.path) !== 'missing') throw conflict('无法确认原文件夹已移走，请先检查原位置和磁盘连接。')
    if (store.getProjectByPath(target)) throw conflict('新位置已添加到工作台，请核对项目列表。')
    const before = await entry(target)
    if (!before?.isDirectory() || await projectLocation(target) !== 'available') throw conflict('无法访问新位置，请重新选择。')
    await checkRepository(target,bindings.tasks)
    await checkCopies(target,bindings.copies,roots)
    const after = await entry(target)
    if (after?.dev !== before.dev || after.ino !== before.ino || await projectLocation(target) !== 'available' ||
        await projectLocation(project.path) !== 'missing' || busy()) {
      throw conflict('检查期间项目状态已变化，请重新核对后再确认。')
    }
    return store.relinkProject(project,target,bindings)
  } finally { release() }
}
