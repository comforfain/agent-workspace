import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants, type BigIntStats} from 'node:fs'
import {lstat, mkdir, open, realpath, unlink} from 'node:fs/promises'
import {isAbsolute, join, relative} from 'node:path'
import {promisify} from 'node:util'
import {baseFiles, captureSnapshot, gitObject, readRegular, snapshotHash, snapshotLimits, type CandidateSnapshot} from './competition-diff.ts'
import {httpError} from './http-input.ts'
import {excludeProjectPath, sensitiveContents} from './project-scope.ts'
import {checkPaths} from './verification-store.ts'
import {git, inspectBase, type WorktreePlan} from './worktrees.ts'

const conflict = (message: string) => httpError(409, message)
const unsafe = () => conflict('有文件重名、位置不对或指向了别处，不能安全地复制这一版。')
const changed = () => conflict('文件或项目版本发生了变化，请刷新后再试。')
const damaged = () => conflict('这一版的文件和记录对不上，请重新检查后再试。')
const special = () => conflict('这一版包含特殊文件或需要更改文件权限，暂时不能接着改。')

export function validateSeed(snapshot: CandidateSnapshot): void {
  validateFiles(snapshot,false)
}

function validateFiles(snapshot: CandidateSnapshot, restoring:boolean): void {
  if (!snapshot?.files?.length || !Array.isArray(snapshot.files)) throw conflict('这一版没有可复制的改动。')
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(snapshot.baseCommit)) throw damaged()
  if (snapshot.files.length > snapshotLimits.files) throw conflict('这一版超过 100 个改动文件，请缩小范围后再试。')
  let previous = ''
  let remaining = snapshotLimits.totalBytes
  const directories = new Map<string, string>()
  for (const file of snapshot.files) {
    if (!file || typeof file.path !== 'string' || file.path.length > 1024 || file.path <= previous) throw damaged()
    previous = file.path
    if (file.status === 'deleted' && !restoring) throw conflict('这一版需要删除文件，暂时不能接着改。原文件会保留。')
    if (file.status === 'deleted' ? file.content !== null || file.hash !== null :
      !['modified', 'added'].includes(file.status) || !Buffer.isBuffer(file.content)) throw damaged()
    if (file.mode !== '100644' && !(file.mode === '100755' && file.status !== 'added')) throw special()
    const length = file.content?.length ?? 0
    if (length > Math.min(remaining, snapshotLimits.fileBytes)) {
      throw conflict('文件太大了。单个文件最多 4 MB，所有改动加起来最多 16 MB。')
    }
    remaining -= length
    const parts = file.path.split('/')
    if (parts.some(p => /^\.git(?:attributes|modules|ignore)$/i.test(p))) {
      throw conflict('这一版改动了 Git 的文件管理规则，暂时不能自动复制。')
    }
    if (parts.length > 64 || parts.some(p => p.length > 255 || /^[^.]{1,6}~[0-9]+(?:\.[^.]{1,3})?$/i.test(p))) throw unsafe()
    let dir = ''
    for (const part of parts.slice(0, -1)) {
      dir += part + '/'
      const key = dir.normalize('NFC').toLowerCase()
      if (directories.has(key) && directories.get(key) !== dir) throw unsafe()
      directories.set(key, dir)
    }
    if (excludeProjectPath(file.path) || (file.content && sensitiveContents(file.content))) {
      throw conflict('这一版含有不宜复制的本地文件或密钥，请先检查改动。')
    }
    if (file.content && createHash('sha256').update(file.content).digest('hex') !== file.hash) throw damaged()
  }
  try { checkPaths(snapshot.files) } catch { throw unsafe() }
  if (snapshotHash(snapshot.baseCommit, snapshot.files) !== snapshot.hash) throw damaged()
}

async function existing(path: string) {
  try { return await lstat(path, {bigint:true}) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unsafe()
  }
}

// Windows 的部分重解析点不会被 Node 标为符号链接。只读取属性，路径走标准输入，绝不拼入命令。
async function checkWindows(paths: string[]) {
  if (process.platform !== 'win32') return
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = [
    "$ErrorActionPreference='Stop'",
    '$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json',
    'foreach ($p in $paths) { if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) {exit 1} }',
  ].join('\n')
  const check = promisify(execFile)(exe, ['-NoProfile', '-NonInteractive', '-Command', command],
    {windowsHide:true, timeout:10000, maxBuffer:16384})
  check.child.stdin?.on('error', () => {})
  check.child.stdin?.end(Buffer.from(JSON.stringify(paths)).toString('base64'))
  await check.catch(() => { throw unsafe() })
}

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode
}

// Git 的状态检查可能复用索引里的时间戳。实际读取要覆盖的字节，允许签出时常见的 LF → CRLF 转换。
function sameBase(data: Buffer, oid: string) {
  const matches = (bytes: Buffer) => createHash(oid.length === 40 ? 'sha1' : 'sha256')
    .update('blob ' + bytes.length + '\0').update(bytes).digest('hex') === oid
  return matches(data) || (data.includes('\r\n') && matches(Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')))
}

async function checkParent(path: string, root: string, expected?: BigIntStats) {
  const stat = await existing(path)
  if (!stat?.isDirectory() || stat.isSymbolicLink() || (expected && !same(stat, expected))
    || await realpath(path) !== path || (path !== root && await existing(join(path, '.git')))) throw unsafe()
  return stat
}

async function checkFile(path: string, expected?: BigIntStats) {
  const stat = await existing(path)
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || await realpath(path) !== path) throw unsafe()
  if (expected && (!same(stat, expected) || stat.ctimeNs !== expected.ctimeNs ||
    stat.mtimeNs !== expected.mtimeNs || stat.size !== expected.size)) throw changed()
  return stat
}

export async function seedPair(project: string, plan: WorktreePlan, baseCommit: string, snapshot: CandidateSnapshot): Promise<void> {
  validateSeed(snapshot)
  if (baseCommit !== snapshot.baseCommit || !isAbsolute(plan.path) || !plan.branch.endsWith('/A')) throw changed()
  await writeFreshCopy(project,plan,snapshot,false)
}

// 先对照提交检查路径和权限。不可重放的归档仍可下载，避免重建到一半才发现版本不匹配。
export async function validateReplay(project:string, snapshot:CandidateSnapshot) {
  validateFiles(snapshot,true)
  const originals = await baseFiles(project,snapshot.baseCommit,snapshot.files.map(file=>file.path))
  let remaining = snapshotLimits.totalBytes
  for (const file of snapshot.files) {
    const original = originals.get(file.path)
    if (file.status === 'added' ? !!original : !original) throw damaged()
    if (!original) continue
    if (original.mode !== file.mode) throw special()
    if (original.size > Math.min(remaining,snapshotLimits.fileBytes)) throw conflict('起始文件太大，请下载归档后手动核对。')
    remaining -= original.size
  }
}

// 仅用于刚刚由重建流程独占创建的工作树。原项目可能已前进，仍按该任务固定的版本核对。
export async function replayFreshCopy(project:string, plan:WorktreePlan, snapshot:CandidateSnapshot) {
  validateFiles(snapshot,true)
  if (!isAbsolute(plan.path) || !/^agent-workspace\/[0-9a-f-]{36}\/(?:A|B|C|web)$/.test(plan.branch)) throw unsafe()
  await writeFreshCopy(project,plan,snapshot,true)
}

async function writeFreshCopy(project:string, plan:WorktreePlan, snapshot:CandidateSnapshot, restoring:boolean) {
  const baseCommit = snapshot.baseCommit
  const files = snapshot.files.map(file => ({...file, content: file.content && Buffer.from(file.content)}))
  const expected = snapshot.hash
  const target = {...plan}
  const [clean, base] = await Promise.all([captureSnapshot(project, target, baseCommit), restoring ? baseCommit : inspectBase(project)])
    .catch(() => { throw changed() })
  if (base !== baseCommit || clean.files.length) throw conflict('项目版本变了，或者新副本里已经有改动。为避免覆盖，已停止复制。')
  const root = await realpath(target.path)
  if (relative(target.path, root)) throw unsafe()
  const names = files.map(file => file.path)
  // 已跟踪的文件即使后来匹配了忽略规则，也仍然属于任务基准。只检查新增路径。
  const newPaths = files.filter(file=>file.status === 'added').map(file=>file.path)
  const [originals, ignored, leftovers] = await Promise.all([
    baseFiles(root, baseCommit, names),
    newPaths.length ? git(root, ['check-ignore', '--no-index', '-z', '--stdin'], [], {input:newPaths.join('\0') + '\0', allowNoMatch:true}) : '',
    gitObject(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']),
  ]).catch(() => { throw unsafe() })
  if (ignored || leftovers.length) throw conflict('新副本里有被忽略的文件，或这版改动会被忽略。为避免覆盖，已停止复制。')

  const parents = new Map<string, BigIntStats | undefined>()
  const originalsOnDisk = new Map<string, BigIntStats>()
  parents.set(root, await checkParent(root, root))
  // 所有文件通过检查之前，不建目录、不截短文件。新增文件不能覆盖任何已有内容。
  for (const file of files) {
    const original = originals.get(file.path)
    if (file.status === 'added' ? !!original : !original) throw damaged()
    if (original && original.mode !== file.mode) throw special()
    let parent = root
    for (const part of file.path.split('/').slice(0, -1)) {
      parent = join(parent, part)
      if (!parents.has(parent)) parents.set(parent, await existing(parent) && await checkParent(parent, root))
    }
    const path = join(root, file.path)
    if (file.status !== 'added') originalsOnDisk.set(path, await checkFile(path))
    else if (await existing(path)) throw unsafe()
  }
  await checkWindows([...Array.from(parents.keys()).filter(path => parents.get(path)), ...originalsOnDisk.keys()])
  let remaining = snapshotLimits.totalBytes
  for (const file of files) {
    if (file.status === 'added') continue
    const absolute = join(root, file.path)
    const {dev, ino, mode, size} = originalsOnDisk.get(absolute)!
    const data = await readRegular({absolute, dev, ino, mode, size:Number(size), kind:'regular'},
      Math.min(remaining, snapshotLimits.fileBytes)).catch(() => { throw changed() })
    if (!data) throw conflict('原文件太大，暂时不能安全地复制这一版。')
    if (!sameBase(data, originals.get(file.path)!.oid) || (file.content && data.equals(file.content))) throw changed()
    remaining -= data.length
  }
  try {
    for (const file of files) {
      let parent = root
      await checkParent(root, root, parents.get(root))
      for (const part of file.path.split('/').slice(0, -1)) {
        parent = join(parent, part)
        const before = parents.get(parent)
        if (!before) await mkdir(parent)
        parents.set(parent, await checkParent(parent, root, before))
      }
      const path = join(root, file.path)
      const before = originalsOnDisk.get(path)
      if (before) await checkFile(path, before)
      if (file.content === null) {
        // 删除清单只适用于新建副本中的基准文件，身份或字节变化会在写入前拦截。
        if (!restoring || !before || file.status !== 'deleted') throw damaged()
        await unlink(path)
        continue
      }
      const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      const handle = await open(path, before ? flags : flags | constants.O_CREAT | constants.O_EXCL)
      try {
        // 先核对打开的文件身份，再截短；绝不用会在打开瞬间覆盖内容的 'w'。
        const opened = await handle.stat({bigint:true})
        if (!opened.isFile() || opened.nlink !== 1n || !same(opened, await checkFile(path, before))) throw unsafe()
        if (before) await handle.truncate(0)
        await handle.writeFile(file.content)
      } finally { await handle.close() }
    }
    if ((await captureSnapshot(project, target, baseCommit)).hash !== expected) throw damaged()
  } catch {
    throw conflict('没能完整复制这一版，已停止。原项目和你选的版本都没有改动。')
  }
}
