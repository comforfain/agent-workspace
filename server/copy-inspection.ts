import {lstat, readFile, readdir, realpath} from 'node:fs/promises'
import {dirname, join, posix, relative, resolve, sep} from 'node:path'
import type {CopyResult} from '../shared/project-copies.ts'
import {projectLocation, projectSize} from './project-location.ts'
import {checkedWorkspace, desktopPlan, git, inspectWorktree, iterationPlan, type WorktreePlan} from './worktrees.ts'

type Copy = WorktreePlan & {id:string; slot:'A'|'B'|'C'|'web'; baseCommit:string}
type Roots = {dataDir:string; desktopRoot?:string}

export function trustedPlan(project:string, copy:Copy, roots:Roots) {
  const desktop = roots.desktopRoot ?? join(roots.dataDir,'worktrees')
  const plan = copy.slot === 'web' ? iterationPlan(desktop,project,copy.id)
    : copy.slot === 'C' ? desktopPlan(desktop,copy.id,project,'C')
    : checkedWorkspace(roots.dataDir,roots.desktopRoot,project,copy.id,{...copy,slot:copy.slot})
  if (plan.path === copy.path && plan.branch === copy.branch && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(copy.baseCommit)) return plan
}

async function registration(project:string, root:string) {
  const marker = join(root,'.git')
  const info = await lstat(marker)
  if (!info.isFile() || info.nlink !== 1 || info.size > 8192) return
  const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readFile(marker,'utf8'))
  if (!pointer) return
  // 先核对指针，避免对从其它位置复制来的 .git 或联接指向的目录执行 Git 检查。
  const admin = resolve(root,pointer[1])
  const original = join(project,'.git')
  const source = await lstat(original)
  if (!source.isDirectory() && !source.isFile()) return
  const common = source.isDirectory() ? original
    : (await git(project,['rev-parse','--path-format=absolute','--git-common-dir'])).replace(/\r?\n$/,'')
  if (relative(dirname(admin),join(common,'worktrees')) || relative(admin,await realpath(admin))) return
  for (const file of ['gitdir','commondir','HEAD']) {
    if (!(await lstat(join(admin,file))).isFile()) return
  }
  return admin
}

// status 会跳过被忽略文件和空目录。先收集预期的文件与目录，再用同一次遍历统计大小并核对索引。
async function trackedEntries(root:string) {
  const index = await git(root,['ls-files','-v','--stage','-z'])
  const files = new Set(['.git']), directories = new Set<string>()
  for (const row of index.split('\0')) {
    if (!row) continue
    const entry = /^H (?:100644|100755) [a-f0-9]+ 0\t(.+)$/s.exec(row)
    if (!entry || entry[1].includes('\uFFFD')) return
    const name = entry[1]
    files.add(name)
    for (let dir = posix.dirname(name); dir !== '.' && !directories.has(dir); dir = posix.dirname(dir)) directories.add(dir)
    if (files.size + directories.size > 100_000) return
  }
  return {files,directories}
}

export async function inspectCopy(projectPath:string, copy:Copy, roots:Roots,
  signal:AbortSignal = new AbortController().signal):Promise<CopyResult> {
  signal.throwIfAborted()
  let plan:WorktreePlan | undefined
  try { plan = trustedPlan(projectPath,copy,roots) } catch { return {state:'invalid'} }
  if (!plan) return {state:'invalid'}
  try {
    const location = await projectLocation(plan.path)
    if (location === 'missing') return {state:'missing'}
    if (location !== 'available') {
      if (!(await lstat(plan.path)).isDirectory() || relative(plan.path,await realpath(plan.path))) return {state:'invalid'}
      return {state:'unknown'}
    }
    if (await projectLocation(projectPath) !== 'available') return {state:'unknown'}
    const admin = await registration(projectPath,plan.path).catch((error:NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!admin) return {state:'invalid'}
    const index = await lstat(join(admin,'index'))
    if (!index.isFile() || index.nlink !== 1) return {state:'unknown'}
    signal.throwIfAborted()
    const snapshot = await inspectWorktree(projectPath,plan,{inspectSubmoduleFiles:false}).catch(() => undefined)
    signal.throwIfAborted()
    if (!snapshot) return {state:'invalid'}
    if (snapshot.head !== copy.baseCommit || snapshot.changedFiles.length) {
      return {state:'modified',size:await projectSize(plan.path,signal)}
    }
    const busy = ['locked','MERGE_HEAD','REVERT_HEAD','CHERRY_PICK_HEAD','BISECT_START','rebase-apply','rebase-merge','sequencer']
    const locked = (await readdir(admin)).some(name => name.endsWith('.lock') || busy.includes(name))
    const expected = locked ? undefined : await trackedEntries(plan.path)
    if (!expected) return {state:'unknown',size:await projectSize(plan.path,signal)}
    let extra = false, special = false
    const root = plan.path
    const size = await projectSize(root,signal,undefined,(dir,item,info)=>{
      const name = (dir === root ? '' : dir.slice(root.length+1).split(sep).join('/')+'/')+item.name
      if (item.isDirectory()) extra ||= !expected.directories.delete(name)
      else if (info) {
        if (info.nlink !== 1) special = true
        extra ||= !expected.files.delete(name)
      } else special = true
    })
    if (special) return {state:'unknown',size}
    if (extra) return {state:'modified',size}
    return {state:size.partial || expected.files.size || expected.directories.size ? 'unknown' : 'clean',size}
  } catch {
    signal.throwIfAborted()
    return {state:'unknown'}
  }
}
