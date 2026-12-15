import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto'
import {lstat, mkdir, mkdtempDisposable, open, readdir, readFile, realpath, rename, unlink, writeFile} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import {basename, dirname, isAbsolute, join, relative} from 'node:path'
import type {ProjectPreparation} from '../shared/project-preparation.ts'
import type {EnvironmentProbes} from './project-environment.ts'
import {filterFlags, git, inspectBase} from './worktrees.ts'
import {readTarget} from './competition-diff.ts'
import {httpError} from './http-input.ts'
import {excludeProjectPath, sensitiveContents} from './project-scope.ts'
import {inspectTestInventory} from './test-inventory.ts'
import {projectProfile} from './project-profile.ts'

const key = randomBytes(32)
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const changed = () => httpError(409, '项目文件或分支已变化，请重新检查后再确认。原需求已保留。')
const stop = (message: string): never => { throw httpError(409, message) }
const exists = (path: string) => lstat(path).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== 'ENOENT') throw e
  return undefined
})
const line = (s: string) => s.replace(/\r?\n$/, '')
const ready = (branch: string): ProjectPreparation => ({kind:'ready', branch, message:'项目已准备好。', files:[], excluded:[]})

type Repo = {root: string; dir: string; fresh: boolean; flags: string[]; scratch?: string}
type Snapshot = {plan: ProjectPreparation; head: string; stage: string[]; index?: Buffer; ignore?: Buffer}

async function ordinaryFile(path: string, limit: number) {
  const info = await exists(path)
  if (!info) return
  if (!info.isFile() || info.nlink > 1 || relative(path, await realpath(path))) stop('发现链接或特殊文件，请先将它移出待保存范围。')
  if (info.size > limit) stop('有文件过大，请先将大型资源加入忽略规则，再重新检查。')
  return readFile(path)
}

// 初次检查在临时空仓库中读取目标的 .gitignore，不在用户项目创建任何文件。
async function repository(root: string, scratch: string): Promise<Repo> {
  if (relative(root, await realpath(root)) || !(await lstat(root)).isDirectory()) stop('项目位置发生了变化，请重新添加文件夹。')
  if (dirname(root) === root || !relative(root, homedir()) || root.split(/[\\/]/).some(name => /^\.git$/i.test(name))) {
    stop('请选一个具体的项目文件夹，不要选整块磁盘、用户主目录或版本记录目录。')
  }
  let dir = join(root, '.git')
  const marker = await exists(dir)
  if (!marker) {
    for (let parent = dirname(root); ; parent = dirname(parent)) {
      if (await exists(join(parent, '.git'))) stop('这是另一个项目的子文件夹，请在左栏添加上层项目根目录。')
      if (parent === dirname(parent)) break
    }
    if (await exists(join(root,'HEAD')) && await exists(join(root,'objects'))) stop('请选择包含源文件的项目目录。')
    await git(scratch, ['init','--quiet','--template=','--initial-branch=main'])
    dir = join(scratch,'.git')
    const flags = await filterFlags(root, ['--git-dir=' + dir, '--work-tree=' + root])
    return {root, dir, fresh:true, flags, scratch: dirname(scratch) === root ? basename(scratch) : undefined}
  }
  if (marker.isSymbolicLink() || !(marker.isDirectory() || marker.isFile())) stop('版本记录路径异常，请先检查项目目录。')
  const top = line(await git(root, ['rev-parse','--show-toplevel']))
  if (relative(root, top)) stop('请在左栏添加项目的根目录。')
  if (marker.isFile()) {
    await inspectBase(root).catch(() => stop('这是一个关联工作区。请在原仓库中保存改动后再继续。'))
    dir = line(await git(root,['rev-parse','--absolute-git-dir']))
  }
  for (const name of ['index.lock','MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge','sequencer','BISECT_START']) {
    if (await exists(join(dir,name))) stop('这个项目正在保存、合并或切换版本。请等操作结束后重新检查。')
  }
  return {root, dir, fresh:false, flags:await filterFlags(root)}
}

function excludedName(name: string) {
  const parts = name.split('/')
  for (let i = 1; i < parts.length; i++) {
    const folder = parts.slice(0,i).join('/') + '/'
    if (excludeProjectPath(folder)) return folder
  }
  return excludeProjectPath(name) ? name : undefined
}

async function snapshot(repo: Repo): Promise<Snapshot> {
  const {root, dir, flags, fresh} = repo
  const ref = line(await git(root, ['symbolic-ref','--quiet','HEAD'], flags).catch(() =>
    stop('当前停在历史版本，请先切回要修改的本地分支。')))
  if (!ref.startsWith('refs/heads/')) stop('请切换到本地开发分支。')
  const branch = ref.slice('refs/heads/'.length)
  const head = line(await git(root, ['rev-parse','--quiet','--verify','HEAD^{commit}'], flags, {allowNoMatch:true}))
  if (!head && !fresh && await git(root,['for-each-ref','--count=1','refs/heads/'],flags)) {
    stop('当前分支还没有版本。请切回已有分支，避免漏掉原项目。')
  }
  const raw = await git(root, ['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=none',
    ...(repo.scratch ? ['--','.',':(exclude,top,literal)' + repo.scratch] : [])], flags)
  if (head && !raw) return {plan: ready(branch), head, stage:[]}
  if (!fresh) {
    const entries = await git(root, ['ls-files','-v','-z'], flags)
    if (entries.split('\0').some(row => /^[a-zS] /.test(row))) {
      stop('部分文件设置了跳过检查。为保留这些改动，工作台不会代为保存这个版本。')
    }
  }
  const index = await ordinaryFile(join(dir,'index'), 32 * 1024 * 1024)
  const ignore = await ordinaryFile(join(dir,'info','exclude'), 1024 * 1024)
  const hash = createHmac('sha256',key).update(JSON.stringify([root, branch, head, fresh, raw,
    index && digest(index), ignore && digest(ignore)]))
  const files: string[] = [], deleted: string[] = [], stage: string[] = []
  const excluded = new Set<string>(), seen = new Set<string>()
  let size = 0
  for (const row of raw.split('\0')) {
    if (!row) continue
    const name = row.slice(3), status = row.slice(0,2)
    if (isAbsolute(name) || /[\x00-\x1f\\\uFFFD]/.test(name) || name.split('/').some(p => !p || p === '.' || p === '..' || /^\.git$/i.test(p))) {
      stop('发现嵌套仓库或特殊路径，请选择单独的项目文件夹。')
    }
    if (seen.has(name) || ![' M',' D','M ','D ','A ','??',' A'].includes(status)) {
      stop('部分文件存在冲突或只暂存了部分修改。请先确认这些改动，工作台不会覆盖暂存内容。')
    }
    seen.add(name)
    const exclude = (path: string) => {
      if (status !== '??') stop('已纳入版本管理的文件可能包含敏感内容或构建产物，请先单独处理：' + name)
      excluded.add(path)
    }
    const skip = excludedName(name)
    if (skip) { exclude(skip); continue }
    if (status.includes('D')) {
      if (await exists(join(root,name))) throw changed()
      deleted.push(name)
    } else {
      const file = join(root,name)
      const info = await exists(file)
      if (!info) throw changed()
      if (info.isDirectory()) stop('发现子项目的改动，请进入子项目先保存它。')
      if (!info.isFile() || info.nlink > 1 || info.size > 32 * 1024 * 1024) { exclude(name); continue }
      if (files.length >= 10000 || (size += info.size) > 256 * 1024 * 1024) {
        stop('本次文件较多，请将依赖、构建产物或大型数据加入忽略规则后重新检查。')
      }
      const bytes = await ordinaryFile(file,32 * 1024 * 1024)
      if (!bytes) throw changed()
      if (sensitiveContents(bytes)) { exclude(name); continue }
      hash.update(JSON.stringify([name,info.mode,digest(bytes)]))
    }
    files.push(name)
    if (status[1] !== ' ') stage.push(name)
  }
  if (!head && !files.length && (await readdir(root)).some(name => name !== '.git' && name !== repo.scratch)) {
    return {head, stage:[], plan:{kind:'blocked', files:[], excluded:[...excluded],
      message:'这个目录中没有可纳入版本的文件。请检查是否选对文件夹，或添加项目源码后重新检查。'}}
  }
  const kind = head ? 'changes' : files.length ? 'initial' : 'empty'
  const message = head ? '保存后，两版都从你现在的进度开始。' :
    kind === 'empty' ? '工作台会建立一个起点，之后就能在这里创建新程序。' :
      '先在本机保留当前文件，两个助手就能分别试改。原文件留在原处。'
  const plan = {kind, message, files, excluded:[...excluded], deleted, branch} satisfies ProjectPreparation
  return {plan:{...plan, token:hash.update(JSON.stringify(plan)).digest('hex')}, head, stage, index, ignore}
}

async function assertUnchanged(repo: Repo, approved: Snapshot) {
  if ((await snapshot(repo)).plan.token !== approved.plan.token) throw changed()
}

// 防止暂存内容或并发编辑混入：逐项核对实际将要提交的路径和 Git 规范化后的内容。
async function verifyIndex(repo: Repo, plan: ProjectPreparation, indexFile: string) {
  const {root,flags} = repo
  const diff = await git(root, ['diff','--cached','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z'],
    flags, {indexFile})
  const paths = diff.split('\0').filter(Boolean)
  if (JSON.stringify(paths.sort()) !== JSON.stringify([...plan.files].sort())) throw changed()
  const removed = new Set(plan.deleted)
  const files = paths.filter(path => !removed.has(path))
  const staged = new Map<string,string>()
  const items = await git(root,['ls-files','--stage','-z'],flags,{indexFile})
  for (const row of items.split('\0')) {
    const entry = /^(100644|100755) ([a-f0-9]+) 0\t(.+)$/.exec(row)
    if (entry) staged.set(entry[3],entry[2])
  }
  if ([...removed].some(path => staged.has(path))) throw changed()
  if (!files.length) return
  const input = files.map(path => './' + path + '\n').join('')
  const hashes = (await git(root,['hash-object','--stdin-paths'],flags,{indexFile,input})).trim().split(/\r?\n/)
  if (hashes.length !== files.length || files.some((path,i) => staged.get(path) !== hashes[i])) throw changed()
}

// 忽略规则只写在本机的 .git/info/exclude，按字面匹配用户已看过的相对路径。
function ignoreRules(paths: string[]) {
  return '\n# Agent Workspace\n' + paths.map(name => '/' + name.replace(/[\\*?[\] ]/g, '\\$&')).join('\n') + '\n'
}

async function commit(repo: Repo, snap: Snapshot, scratch: string) {
  const {root, dir, flags, fresh} = repo
  const {plan, head, stage} = snap
  const index = join(dir,'index'), lock = index + '.lock'
  const destination = join(dir,'info','exclude')
  if (plan.excluded.length) {
    const parent = dirname(destination)
    await mkdir(parent, {recursive:true})
    if (relative(parent, await realpath(parent))) stop('忽略规则目录不是普通目录，已停止。')
  }
  // 预先在独立索引中生成候选树，正常检查和失败都不触碰用户的暂存区。
  const shadow = join(scratch,'candidate-index')
  if (snap.index) await writeFile(shadow,snap.index,{flag:'wx'})
  else await git(root,['read-tree',...(head ? [head] : ['--empty'])],flags,{indexFile:shadow})
  if (stage.length) await git(root,['--literal-pathspecs','add','-A','--pathspec-from-file=-','--pathspec-file-nul'],
    flags,{indexFile:shadow,input:stage.join('\0') + '\0'})
  const tree = line(await git(root,['write-tree'],flags,{indexFile:shadow}))
  await verifyIndex(repo,plan,shadow)
  const target = 'refs/heads/' + plan.branch
  const needsCommit = !head || line(await git(root,['rev-parse',head + '^{tree}'],flags)) !== tree
  await assertUnchanged(repo,snap)
  const next = needsCommit ? line(await git(root, ['commit-tree',tree,...(head ? ['-p',head] : []),
    '-m',head ? '保存协作前的本地改动' : '建立项目初始版本'], [...flags,
    '-c','user.name=Agent Workspace','-c','user.email=workspace@localhost','-c','commit.gpgsign=false'])) : head
  const handle = await open(lock,'wx')
  let installed = false
  let updated = false
  let written: Buffer | undefined
  try {
    await handle.writeFile(await readFile(shadow))
    await handle.close()
    await assertUnchanged(repo,snap)
    if (plan.excluded.length) {
      const extra = ignoreRules(plan.excluded)
      await writeFile(destination,extra,{flag: snap.ignore ? 'a' : 'wx'})
      written = Buffer.concat([snap.ignore ?? Buffer.alloc(0),Buffer.from(extra)])
      const ignored = await git(root,['check-ignore','--stdin','-z'],flags,
        {input:plan.excluded.join('\0') + '\0',allowNoMatch:true})
      if (ignored.split('\0').filter(Boolean).length !== plan.excluded.length) {
        stop('项目现有规则要求保留某些排除项，请先检查 .gitignore。')
      }
    }
    // 若提交成功而索引未安装，按旧值核对并回退引用，绝不覆盖外部操作。
    if (needsCommit) {
      await git(root,['update-ref','--no-deref',target,next,head || '0'.repeat(next.length)],flags)
      updated = true
    }
    await rename(lock,index)
    installed = true
    if (fresh) {
      if (await exists(join(root,'.git'))) throw changed()
      await rename(dir,join(root,'.git'))
    }
  } catch (error) {
    if (!fresh && !installed) {
      try {
        if (updated) await git(root,['update-ref','--no-deref',target,head || '0'.repeat(next.length),next],flags)
        if (written) {
          if (!(await ordinaryFile(destination,written.length))?.equals(written)) throw changed()
          if (snap.ignore) await writeFile(destination,snap.ignore)
          else await unlink(destination)
        }
      } catch { stop('保存过程中项目被其他程序改动。为保护新内容，工作台已停止，请先核对版本记录与忽略规则。') }
    }
    throw error
  } finally {
    await handle.close()
    if (!installed) await unlink(lock).catch(() => {})
  }
}

// 项目提示和测试清单不参与版本确认令牌，也不能使被排除的文件进入暂存区。
async function describePreparation(root: string, plan: ProjectPreparation, probes?: EnvironmentProbes): Promise<ProjectPreparation> {
  if (plan.kind === 'blocked') return plan
  const [testInventory,profile] = await Promise.all([
    plan.kind === 'ready' ? inspectTestInventory(root) : inspectTestInventory(root, plan.excluded, plan.files),
    projectProfile(root, plan.excluded, plan.kind === 'empty', probes),
  ])
  return {...plan, testInventory, profile}
}

export async function prepareProject(root: string, token?: string, probes?: EnvironmentProbes): Promise<ProjectPreparation> {
  try {
    if (!isAbsolute(root) || relative(root,await realpath(root))) throw changed()
    const fresh = !await exists(join(root,'.git'))
    // 新仓库仅在确认后才在目标盘准备元数据。整个版本准备好后一次放入 .git。
    await using temp = await mkdtempDisposable(join(token && fresh ? root : tmpdir(),'.aw-prepare-'))
    const repo = await repository(root,temp.path)
    const snap = await snapshot(repo)
    if (token === undefined) return describePreparation(root, snap.plan, probes)
    if (!token || snap.plan.token !== token || fresh !== repo.fresh) throw changed()
    await commit(repo,snap,temp.path)
  } catch (error) {
    const reason = error instanceof Error && 'statusCode' in error && !error.message.startsWith('Git 执行失败')
      ? error.message : '暂时无法准备项目。请确认已安装 Git，目录可访问，且没有其他程序在保存版本。'
    if (token !== undefined) throw httpError(409,reason)
    return {kind:'blocked', files:[], excluded:[], message:reason}
  }
  try {
    const base = await inspectBase(root)
    const target = await readTarget(root)
    if (base !== target.head) throw changed()
    return describePreparation(root, ready(target.branch), probes)
  } catch { throw httpError(409,'本地版本已保存，但仍有待处理的改动。请重新检查项目。') }
}
