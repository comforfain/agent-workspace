import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export interface WorktreePlan { path: string; branch: string }

function conflict(message: string) {
  return Object.assign(new Error(message), { statusCode: 409 })
}

function samePath(a: string, b: string) {
  return path.relative(a, b) === ''
}

function contains(parent: string, candidate: string) {
  const relative = path.relative(parent, candidate)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

export async function git(cwd: string, args: string[], flags: string[] = [], options: {
  input?: string; allowNoMatch?: boolean; indexFile?: string
} = {}): Promise<string> {
  // 排除调用服务时继承的 Git 仓库定位变量，所有操作都以显式指定的目录为准。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1' })
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile
  try {
    const result = execute('git', [
      '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', ...flags, ...args,
    ], { cwd, env, windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    if (options.input !== undefined && result.child.stdin) {
      // Git 提前退出时可能关闭管道；实际错误和退出码由同一子进程返回。
      result.child.stdin.on('error', () => {})
      result.child.stdin.end(options.input)
    }
    return (await result).stdout
  } catch (error) {
    const reason = error as NodeJS.ErrnoException & { stderr?: string }
    if (options.allowNoMatch && Number(reason.code) === 1 && !reason.stderr?.trim()) return ''
    const detail = reason.stderr?.trim().slice(-600) || reason.code || '命令未能完成'
    throw conflict('Git 执行失败：' + detail)
  }
}

// 在 checkout/status 之前由 Git 自己解析文件属性。只有实际用到的外部转换会阻塞。
export async function filterFlags(cwd: string, repository: string[] = []) {
  const config = await git(cwd, ['config', '--null', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'], repository, { allowNoMatch: true })
  const commands = new Map<string, boolean>()
  for (const entry of config.split('\0').filter(Boolean)) {
    const eol = entry.indexOf('\n')
    if (eol >= 0) commands.set(entry.slice(0, eol), Boolean(entry.slice(eol + 1)))
  }
  const flags = [...repository]
  const drivers = new Set<string>()
  for (const [key, enabled] of commands) {
    if (!enabled) continue
    if (key.includes('=') || /[\r\n]/.test(key)) throw conflict('当前仓库使用无法安全处理的 Git 过滤器名称。')
    drivers.add(key.slice('filter.'.length, key.lastIndexOf('.')))
    flags.push('-c', key + '=')
  }
  if (!drivers.size) return flags
  // 属性在预检和写入之间被更改时，Git 也须拒绝缺失的转换，防止静默写入原始内容。
  for (const driver of drivers) flags.push('-c', 'filter.' + driver + '.required=true')
  const paths = await git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], flags)
  if (!paths) return flags
  for (const source of [[], ['--cached']]) {
    const raw = await git(cwd, ['check-attr', ...source, '-z', '--stdin', 'filter'], flags, { input: paths })
    const attrs = raw.split('\0')
    for (let i = 0; i + 2 < attrs.length; i += 3) {
      if (drivers.has(attrs[i + 2])) throw conflict(`文件 ${attrs[i]} 使用外部 Git 过滤器 ${attrs[i + 2]}，当前工作台暂不支持自动准备此工作区。`)
    }
  }
  return flags
}

function singleLine(raw: string) {
  return raw.replace(/\r?\n$/, '')
}

async function gitRoot(directory: string) {
  const canonical = await realpath(directory).catch((error: NodeJS.ErrnoException) => { throw conflict('无法访问项目或任务工作区目录：' + error.message) })
  if (!samePath(canonical, directory)) throw conflict('目录指向已改变，请重新确认路径。')
  if (!(await itemAt(path.join(canonical, '.git')))) throw conflict('此目录没有 .git，请选择至少已有一次提交的 Git 仓库根目录。')
  const top = singleLine(await git(canonical, ['rev-parse', '--show-toplevel']))
  if (!samePath(top, canonical)) throw conflict('请选择 Git 仓库的工作树根目录。')
  return canonical
}

async function head(cwd: string) {
  const hash = singleLine(await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']))
  if (!commit.test(hash)) throw conflict('工作区没有可识别的提交。')
  return hash
}

async function changes(cwd: string, flags: string[], inspectSubmoduleFiles = true) {
  // -z 保留文件名中的空格和换行；关闭重命名合并，同时列出变化的两个路径。
  const raw = await git(cwd, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=' + (inspectSubmoduleFiles ? 'none' : 'dirty')], flags)
  return raw.split('\0').filter(Boolean).map(entry => entry.slice(3))
}

export async function inspectBase(projectPath: string, dirtyMessage?:string): Promise<string> {
  const cwd = await gitRoot(projectPath)
  const base = await head(cwd).catch((error: Error) => { throw conflict('项目需要至少一个可读取的 Git 提交。' + error.message) })
  const changed = await changes(cwd, await filterFlags(cwd))
  if (changed.length) throw conflict(dirtyMessage ?? '项目存在未提交修改，请先处理这些文件：' + changed.slice(0, 5).join('、'))
  return base
}

export function workspacePlan(root: string, taskId: string, slot: 'A' | 'B'): WorktreePlan {
  if (!path.isAbsolute(root) || !uuid.test(taskId) || (slot !== 'A' && slot !== 'B')) throw conflict('工作区位置或任务标识无效。')
  return { path: path.join(root, taskId, slot), branch: 'agent-workspace/' + taskId + '/' + slot }
}

// 桌面端按 <独立目录>/<原仓库名> 关联工作树。已有 C 工作区沿用原来的无后缀目录。
export function desktopPlan(root: string, taskId: string, project: string, slot: 'A' | 'B' | 'C'): WorktreePlan {
  const repository = path.basename(project)
  if (!path.isAbsolute(root) || !uuid.test(taskId) || !['A', 'B', 'C'].includes(slot) || !path.isAbsolute(project) || !repository
    || repository === '..' || repository === '.' || repository.toLowerCase() === '.git') throw conflict('桌面工作区位置无效。')
  const name = 'agent-workspace-' + taskId + (slot === 'C' ? '' : '-' + slot)
  return { path: path.join(root, name, repository), branch: 'agent-workspace/' + taskId + '/' + slot }
}

// 优化工作区使用服务端生成的版本 ID，每次独立签出，不能与原任务的三份工作区混用。
export function iterationPlan(root: string, project: string, iterationId: string): WorktreePlan {
  const original = desktopPlan(root, iterationId, project, 'C')
  return {path: path.join(path.dirname(original.path) + '-web', path.basename(project)),
    branch: 'agent-workspace/' + iterationId + '/web'}
}

export function checkedWorkspace(dataDir: string, desktopRoot: string | undefined, project: string, taskId: string,
  workspace: WorktreePlan & { slot: 'A' | 'B' }): WorktreePlan {
  // 仅从服务端已知目录重建路径，不从已存记录反推受信任的根目录。
  const plans = [workspacePlan(path.join(dataDir, 'worktrees'), taskId, workspace.slot)]
  if (desktopRoot) plans.push(desktopPlan(desktopRoot, taskId, project, workspace.slot))
  const expected = plans.find(p => p.path === workspace.path && p.branch === workspace.branch)
  if (!expected) throw conflict('工作区路径或分支与本任务不匹配。')
  return expected
}

export async function preparationPlan(dataDir: string, desktopRoot: string | undefined, project: string,
  taskId: string, slot: 'A' | 'B'): Promise<WorktreePlan> {
  const original = workspacePlan(path.join(dataDir, 'worktrees'), taskId, slot)
  if (!desktopRoot) return original
  const current = desktopPlan(desktopRoot, taskId, project, slot)
  if (!(await itemAt(original.path))) return current
  // 老任务可能只创建了 A 就被中断。只复用已登记的工作树，不移动或重签已有分支。
  if (await itemAt(current.path)) throw conflict('同一任务槽位存在两处工作区，请核对后重试。')
  await inspectWorktree(project, original)
  return original
}

async function itemAt(location: string) {
  try { return await lstat(location) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function checkLocation(project: string, plan: WorktreePlan) {
  const dir = path.dirname(plan.path)
  const slot = path.basename(plan.path)
  const id = path.basename(dir)
  const desktop = /^agent-workspace-([a-f0-9-]{36})(?:-([AB]|web))?$/.exec(id)
  const expected = desktop?.[2] === 'web' ? iterationPlan(path.dirname(dir), project, desktop[1]) : desktop
    ? desktopPlan(path.dirname(dir), desktop[1], project, desktop[2] === 'A' ? 'A' : desktop[2] === 'B' ? 'B' : 'C')
    : slot === 'A' || slot === 'B' ? workspacePlan(path.dirname(dir), id, slot) : null
  if (!expected) throw conflict('工作区路径无效。')
  if (plan.path !== expected.path || plan.branch !== expected.branch || contains(project, plan.path) || contains(plan.path, project)) {
    throw conflict('工作区位置与受管的任务分支不匹配，或与项目目录重叠。')
  }
  // 首次创建时目标可能不存在。核对最近的已存在祖先，避免经由目录联接越界。
  let existing = plan.path
  while (!(await itemAt(existing))) {
    const parent = path.dirname(existing)
    if (parent === existing) throw conflict('无法访问工作区根目录。')
    existing = parent
  }
  const canonical = await realpath(existing).catch(() => { throw conflict('工作区路径已失效。') })
  if (!samePath(canonical, existing)) throw conflict('工作区路径已被符号链接或目录联接重定向。')
}

async function commonDir(cwd: string) {
  return realpath(singleLine(await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])))
}

export async function inspectWorktree(projectPath: string, plan: WorktreePlan, options: { inspectSubmoduleFiles?: boolean } = {}): Promise<{ head: string; changedFiles: string[] }> {
  const project = await gitRoot(projectPath)
  await checkLocation(project, plan)
  if (!(await itemAt(plan.path))?.isDirectory()) throw conflict('任务工作区不存在或已移动。')
  const cwd = await gitRoot(plan.path)
  const [origin, common, admin, ref] = await Promise.all([
    commonDir(project), commonDir(cwd), git(cwd, ['rev-parse', '--absolute-git-dir']), git(cwd, ['symbolic-ref', '--quiet', 'HEAD']),
  ])
  if (!samePath(origin, common) || singleLine(ref) !== 'refs/heads/' + plan.branch) throw conflict('任务工作区的仓库或分支已改变。')
  // 关联工作树的 gitdir 有回指文件。复制或挪动带 .git 指针的目录不会通过这项校验。
  const adminDir = await realpath(singleLine(admin))
  const dotGit = path.join(cwd, '.git')
  if (!samePath(path.dirname(adminDir), path.join(origin, 'worktrees')) || !(await itemAt(dotGit))?.isFile()) {
    throw conflict('工作区缺少受管 Git 登记。')
  }
  const backlink = path.resolve(adminDir, singleLine(await readFile(path.join(adminDir, 'gitdir'), 'utf8')))
  if (!samePath(backlink, dotGit)) throw conflict('Git 工作区登记指向另一个位置。')
  return { head: await head(cwd), changedFiles: await changes(cwd, await filterFlags(cwd), options.inspectSubmoduleFiles) }
}

export async function ensureWorktree(projectPath: string, baseCommit: string, plan: WorktreePlan): Promise<void> {
  if (!commit.test(baseCommit)) throw conflict('基准提交必须是完整的 Git 提交哈希。')
  const base = await inspectBase(projectPath)
  if (base !== baseCommit) throw conflict('项目 HEAD 已偏离冻结的基准提交。')
  await checkLocation(projectPath, plan)
  if (!(await itemAt(plan.path))) {
    await mkdir(path.dirname(plan.path), { recursive: true })
    await checkLocation(projectPath, plan)
    await git(projectPath, ['worktree', 'add', '-b', plan.branch, '--', plan.path, baseCommit], await filterFlags(projectPath))
  }
  const snapshot = await inspectWorktree(projectPath, plan)
  if (snapshot.head !== baseCommit || snapshot.changedFiles.length) throw conflict('已有任务工作区偏离基准或包含修改，请检查后再继续。')
  if (await inspectBase(projectPath) !== baseCommit) throw conflict('准备期间项目的基准提交发生变化。')
}
