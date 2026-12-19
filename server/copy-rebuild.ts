import type {BigIntStats} from 'node:fs'
import {lstat, mkdir, readdir} from 'node:fs/promises'
import {dirname, isAbsolute, join, relative, sep} from 'node:path'
import {trustedPlan} from './copy-inspection.ts'
import {projectLocation} from './project-location.ts'
import {filterFlags, git, inspectWorktree, type WorktreePlan} from './worktrees.ts'

type Copy = Parameters<typeof trustedPlan>[1]
type Roots = Parameters<typeof trustedPlan>[2]
class RebuildConflict extends Error { statusCode = 409 }
const conflict = (message:string) => new RebuildConflict(message)
const line = (value:string) => value.replace(/\r?\n$/,'')

function contains(root:string, candidate:string) {
  const path = relative(root,candidate)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..'+sep)
}

async function entry(path:string) {
  try { return await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

function sameDirectory(before:BigIntStats, current:BigIntStats) {
  return before.isDirectory() && current.isDirectory() && before.dev === current.dev && before.ino === current.ino
}

async function checkProject(project:string) {
  const marker = join(project,'.git')
  const invalid = () => conflict('无法确认原项目的 Git 根目录，请先核对项目位置和版本记录。')
  if (await projectLocation(project) !== 'available' || await projectLocation(marker) !== 'available') throw invalid()
  const paths = line(await git(project,['rev-parse','--path-format=absolute','--show-toplevel','--git-dir','--git-common-dir'])).split(/\r?\n/)
  if (paths.length !== 3 || relative(project,paths[0]) || relative(marker,paths[1]) || relative(marker,paths[2])) throw invalid()
  return lstat(marker,{bigint:true})
}

async function checkBindings(project:string, plan:WorktreePlan, base:string) {
  const ref = 'refs/heads/'+plan.branch
  const marker = join(project,'.git')
  for (const lock of ['HEAD.lock','index.lock','packed-refs.lock',ref+'.lock']) {
    if (await entry(join(marker,lock))) throw conflict('Git 正在使用项目或原分支，请等操作结束后重新检查。')
  }
  // 不解析短名称来判断身份，以免误用同名标签、符号引用或远程分支。
  const refs = await git(project,['for-each-ref','--format=%(objectname)%00%(objecttype)%00%(refname)%00%(symref)',
    ref,'refs/tags/'+plan.branch,'refs/'+plan.branch])
  if (line(refs) !== [base,'commit',ref,''].join('\0')) {
    throw conflict('原分支不存在、名称有歧义或已经偏离任务的起始版本。请先核对 Git 记录。')
  }
  const busy = () => conflict('原位置或分支仍有 Git 工作树登记，或登记不完整。请先检查原副本和锁定状态。')
  const directory = join(marker,'worktrees')
  const state = await projectLocation(directory)
  if (state === 'unavailable') throw busy()
  const admins = state === 'missing' ? [] : await readdir(directory,{withFileTypes:true})
  if (admins.some(item=>!item.isDirectory())) throw busy()
  const list = await git(project,['worktree','list','--porcelain','-z'])
  const records = list.split('\0\0').filter(Boolean)
  // Git 可能略过损坏的登记。多出来的管理目录也不能当成空闲。
  if (records.length !== admins.length+1) throw busy()
  for (const record of records) {
    const [location,...fields] = record.split('\0')
    const path = location.slice('worktree '.length)
    if (!location.startsWith('worktree ') || !isAbsolute(path) || path.includes('\uFFFD') ||
      contains(path,plan.path) || contains(plan.path,path) || fields.includes('branch '+ref)) throw busy()
  }
}

async function checkoutFlags(project:string, base:string) {
  if (line(await git(project,['config','--type=bool','--default=false','--get','core.sparseCheckout'])) !== 'false') {
    throw conflict('项目使用稀疏检出，无法确认副本会包含完整的起始文件。请先手动核对。')
  }
  // 主项目可能已前进。还要检查原提交中的属性，防止重新签出时触发当前项目用不到的外部过滤器。
  const blocked = () => conflict('起始版本含链接、子模块、外部文件转换或无法核对的文件，暂不能自动重建。')
  const flags = await filterFlags(project).catch(()=>{throw blocked()})
  const tree = await git(project,['ls-tree','-r','-z',base],flags)
  const paths = tree.split('\0').filter(Boolean).map(row=>{
    if (!/^100(?:644|755) blob [a-f0-9]+\t/.test(row) || row.includes('\uFFFD')) throw blocked()
    return row.slice(row.indexOf('\t')+1)
  })
  if (paths.length) {
    const attrs = await git(project,['check-attr','--source='+base,'-z','--stdin','filter'],flags,{input:paths.join('\0')+'\0'})
    const fields = attrs.split('\0')
    if (fields.length !== paths.length*3+1 || paths.some((path,i)=>fields[i*3] !== path ||
      !['unspecified','unset'].includes(fields[i*3+2]))) throw blocked()
  }
  return flags
}

async function prepare(project:string, copy:Copy, roots:Roots) {
  try {
    const plan = trustedPlan(project,copy,roots)
    if (!plan || contains(project,plan.path) || contains(plan.path,project) || plan.path.split(sep).some(part=>/^\.git$/i.test(part))) {
      throw conflict('副本位置、原分支或任务记录不匹配，请重新检查。')
    }
    if (await projectLocation(plan.path) !== 'missing') throw conflict('无法确认原副本目录缺失，请核对位置、磁盘连接和权限。')
    const marker = await checkProject(project)
    await checkBindings(project,plan,copy.baseCommit)
    const flags = await checkoutFlags(project,copy.baseCommit)
    return {plan,flags,marker}
  } catch (error) {
    if (error instanceof RebuildConflict) throw error
    throw conflict('无法核对原副本的位置和 Git 记录，请先检查项目与访问权限。')
  }
}

export async function checkRebuild(projectPath:string, copy:Copy, roots:Roots):Promise<void> {
  await prepare(projectPath,{...copy},roots)
}

// 不复用已有空目录。逐层独占创建，避免递归建目录时沿失效的目录联接写到别处。
async function reserve(path:string) {
  const pending = [path]
  for (let parent = dirname(path); await projectLocation(parent) === 'missing'; parent = dirname(parent)) pending.push(parent)
  for (const next of pending.reverse()) {
    if (await projectLocation(dirname(next)) !== 'available') throw conflict('副本的上级目录不可用。')
    await mkdir(next)
  }
  if (await projectLocation(path) !== 'available') throw conflict('副本路径已变化。')
  return lstat(path,{bigint:true})
}

export async function rebuildCopy(projectPath:string, copy:Copy, roots:Roots):Promise<void> {
  const original = {...copy}
  const {plan,flags,marker} = await prepare(projectPath,original,roots)
  try {
    const before = await reserve(plan.path)
    if (!sameDirectory(marker,await checkProject(projectPath))) throw conflict('原项目登记已变化。')
    await checkBindings(projectPath,plan,original.baseCommit)
    const current = await lstat(plan.path,{bigint:true})
    if (!sameDirectory(before,current) ||
      await projectLocation(plan.path) !== 'available' || (await readdir(plan.path)).length) throw conflict('新目录已变化。')
    await git(projectPath,['worktree','add','--no-guess-remote','--',plan.path,plan.branch],flags)
    const snapshot = await inspectWorktree(projectPath,plan,{inspectSubmoduleFiles:false})
    if (snapshot.head !== original.baseCommit || snapshot.changedFiles.length ||
      !sameDirectory(before,await lstat(plan.path,{bigint:true}))) throw conflict('副本已偏离起始版本。')
  } catch {
    throw conflict('未能完整确认重建结果，可能留下了新目录或 Git 登记。请保留现场并重新检查副本，工作台不会自动清理。')
  }
}
