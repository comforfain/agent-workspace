import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { diff, promisify } from 'node:util'
import { httpError } from './http-input.ts'
import { inspectWorktree, type WorktreePlan } from './worktrees.ts'

export interface CompetitionFile {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'typechanged'
  patch: string
  truncated?: boolean
}

const execute = promisify(execFile)
const maxFiles = 100
const maxFileBytes = 64 * 1024
const maxLines = 2000
const maxPatchChars = 20 * 1024
const maxTotalPatchChars = 200 * 1024

async function inspectBaseline(project: string, plan: WorktreePlan, base: string) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw httpError(409, '工作区缺少有效的基准提交。')
  const snapshot = await inspectWorktree(project, plan, { inspectSubmoduleFiles: false })
  if (snapshot.head !== base) throw httpError(409, '工作区 HEAD 已偏离任务基准提交，请检查该分支是否产生了新提交。')
  return snapshot
}

export async function assertCleanCompetitionWorktree(project: string, plan: WorktreePlan, base: string) {
  const { changedFiles } = await inspectBaseline(project, plan, base)
  if (changedFiles.length) throw httpError(409, '并行实现需要干净的工作区，请先处理已有改动：' + changedFiles.slice(0, 5).join('、'))
}

// 只读树和 blob 原始对象，不调用仓库声明的 diff、textconv 或 checkout 过滤器。
export async function gitObject(cwd: string, args: string[], maxBuffer = 1024 * 1024) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1'
  })
  const { stdout } = await execute('git', ['--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', ...args], {
    cwd, env, encoding: 'buffer', windowsHide: true, timeout: 15_000, maxBuffer
  })
  return stdout
}

type BaseFile = { mode: string; oid: string; size: number }
export async function baseFiles(cwd: string, base: string, names: string[]) {
  const files = new Map<string, BaseFile>()
  // 分批传递实际文件名，避免较长路径超过 Windows 的命令行长度。
  for (let pos = 0; pos < names.length;) {
    const args = [names[pos++]]
    let length = args[0].length
    while (pos < names.length && length + names[pos].length < 8192) {
      length += names[pos].length + 3
      args.push(names[pos++])
    }
    const data = await gitObject(cwd, ['ls-tree', '-l', '-z', base, '--', ...args])
    for (const entry of data.toString('utf8').split('\0').filter(Boolean)) {
      const separator = entry.indexOf('\t')
      const [mode, , oid, size] = entry.slice(0, separator).trim().split(/\s+/)
      files.set(entry.slice(separator + 1), { mode, oid, size: Number(size) })
    }
  }
  return files
}

function checkedName(name: string) {
  const trimmed = name.replace(/\/$/, '')
  const parts = trimmed.split('/')
  if (path.isAbsolute(trimmed) || parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
    || (process.platform === 'win32' && /[\\:]/.test(trimmed))) throw httpError(409, 'Git 返回了无法安全读取的工作区路径。')
  return trimmed
}

type DiskFile = { kind: 'regular' | 'hardlink' | 'other'; absolute: string; size: number; dev: bigint; ino: bigint; mode: bigint }
export async function diskFile(root: string, name: string, strict = false): Promise<DiskFile | undefined> {
  const parts = name.split('/')
  let current = root
  try {
    for (const [i, part] of parts.entries()) {
      current = path.join(current, part)
      const stat = await lstat(current, { bigint: true })
      // Git 将被链接取代的父目录下的原文件视为删除。始终不穿过这个链接去读内容。
      if (i + 1 < parts.length) {
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          if (strict) throw httpError(409, '候选文件的父目录不是普通目录，或已被链接替换。')
          return undefined
        }
        continue
      }
      const kind = !stat.isFile() || stat.isSymbolicLink() ? 'other' : stat.nlink === 1n ? 'regular' : 'hardlink'
      return { kind, absolute: current, size: Number(stat.size), dev: stat.dev, ino: stat.ino, mode: stat.mode }
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

export async function readRegular(file: DiskFile, limit = maxFileBytes) {
  if (path.relative(file.absolute, await realpath(file.absolute)) !== '') throw httpError(409, '读取时文件路径发生重定向。')
  const handle = await open(file.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== file.dev || opened.ino !== file.ino || opened.mode !== file.mode
      || path.relative(file.absolute, await realpath(file.absolute)) !== '') throw httpError(409, '读取时文件已被替换。')
    if (opened.size > BigInt(limit)) return undefined
    const buffer = Buffer.alloc(Number(opened.size))
    let consumed = 0
    while (consumed < buffer.length) {
      const { bytesRead } = await handle.read(buffer, consumed, buffer.length - consumed, consumed)
      if (bytesRead === 0) throw httpError(409, '读取期间文件被修改。')
      consumed += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs
      || after.nlink !== 1n) throw httpError(409, '读取期间文件被修改。')
    return buffer
  } finally { await handle.close() }
}

function decodeText(buffer: Buffer) {
  if (buffer.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
  } catch { return undefined }
}

export function textLines(buffer: Buffer) {
  const text = decodeText(buffer)
  if (text === undefined) return undefined
  return text.replaceAll('\r\n', '\n').match(/[^\n]*\n|[^\n]+$/g) ?? []
}

export function assertAcceptancePath(modulePath: string): void {
  // 各平台都按同一套相对路径解析，拒绝 Windows 设备名、备用数据流和路径别名。
  if (typeof modulePath !== 'string' || modulePath.length > 512 || !modulePath.isWellFormed()
    || !/\.m?js$/.test(modulePath) || /[\u0000-\u001f<>:"\\|?*]/.test(modulePath)
    || modulePath.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part))) {
    throw httpError(400, '验收模块须为工作区内的 .js 或 .mjs 相对路径，使用 / 分隔，不能包含隐藏路径或特殊文件名。')
  }
}

export async function readAcceptanceSource(project: string, plan: WorktreePlan, base: string, modulePath: string): Promise<string> {
  assertAcceptancePath(modulePath)
  await inspectBaseline(project, plan, base)
  try {
    const file = await diskFile(plan.path, modulePath)
    if (file?.kind !== 'regular') throw httpError(409, '验收模块不存在，或路径包含链接、硬链接或特殊文件。')
    const bytes = file.size <= maxFileBytes ? await readRegular(file) : undefined
    if (!bytes) throw httpError(409, '验收模块超过 64 KiB。')
    const source = decodeText(bytes)
    if (source === undefined) throw httpError(409, '验收模块必须是无空字节的 UTF-8 文本。')
    // 保留原始 BOM 和换行，确保验收记录中计算的摘要对应磁盘字节。
    return source
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw httpError(409, '无法读取验收模块，请检查文件路径及权限后重试。')
    throw error
  }
}

export function linePatch(before: string[], after: string[], filename: string, status: CompetitionFile['status']) {
  const name = /[\r\n\t"]/.test(filename) ? JSON.stringify(filename) : filename
  const header = ['--- ' + (status === 'added' ? '/dev/null' : 'a/' + name), '+++ ' + (status === 'deleted' ? '/dev/null' : 'b/' + name)]
  let oldLine = 1
  let newLine = 1
  const rows = diff(before, after).map(([op, line]) => {
    const row = { op, line, oldLine, newLine }
    if (op >= 0) oldLine++
    if (op <= 0) newLine++
    return row
  })
  const ranges: { start: number; end: number }[] = []
  for (const [i, row] of rows.entries()) {
    if (row.op === 0) continue
    const start = Math.max(0, i - 3)
    const end = Math.min(rows.length, i + 4)
    const last = ranges.at(-1)
    if (last && start <= last.end) last.end = end
    else ranges.push({ start, end })
  }
  for (const { start, end } of ranges) {
    const chunk = rows.slice(start, end)
    const oldCount = chunk.filter(row => row.op >= 0).length
    const newCount = chunk.filter(row => row.op <= 0).length
    const first = chunk[0]
    header.push('@@ -' + (first.oldLine - Number(!oldCount)) + ',' + oldCount + ' +' + (first.newLine - Number(!newCount)) + ',' + newCount + ' @@')
    for (const { op, line } of chunk) {
      const prefix = op > 0 ? '-' : op < 0 ? '+' : ' '
      header.push(prefix + line.replace(/\r?\n$/, ''))
      if (!line.endsWith('\n')) header.push('\\ No newline at end of file')
    }
  }
  return ranges.length ? header.join('\n') : '文本内容相同，文件的换行符发生了变化。'
}

async function preview(cwd: string, name: string, original: BaseFile | undefined, remaining: number): Promise<CompetitionFile | undefined> {
  const working = await diskFile(cwd, name)
  if (!original && !working) return undefined
  const plainOriginal = !original || original.mode === '100644' || original.mode === '100755'
  const status = !original ? 'added' : !working ? 'deleted' : plainOriginal !== (working.kind !== 'other') ? 'typechanged' : 'modified'
  const result: CompetitionFile = { path: name, status, patch: '' }
  if (!plainOriginal || (working && working.kind !== 'regular')) {
    result.patch = '链接、目录、硬链接或其他特殊文件，仅展示路径。'
    return result
  }
  if ((original?.size ?? 0) > maxFileBytes || (working?.size ?? 0) > maxFileBytes || remaining <= 0) {
    return { ...result, patch: '已达到差异预览的大小上限。', truncated: true }
  }
  const oldData = original ? await gitObject(cwd, ['cat-file', 'blob', original.oid]) : Buffer.alloc(0)
  const newData = working ? await readRegular(working) : Buffer.alloc(0)
  if (!newData) return { ...result, patch: '已达到差异预览的大小上限。', truncated: true }
  const before = textLines(oldData)
  const after = textLines(newData)
  if (!before || !after) return { ...result, patch: '二进制或非 UTF-8 文件，仅展示路径。' }
  if (before.length > maxLines || after.length > maxLines) return { ...result, patch: '文件行数超过差异预览上限。', truncated: true }
  if (oldData.equals(newData)) {
    result.patch = status === 'modified' ? '磁盘内容与基准相同，请检查文件模式或暂存区。' : '空文件。'
    return result
  }
  const patch = linePatch(before, after, name, status)
  const limit = Math.min(maxPatchChars, remaining)
  if (patch.length > limit) return { ...result, patch: patch.slice(0, limit) + '\n…（预览已截断）', truncated: true }
  return { ...result, patch }
}

export async function collectCompetitionDiff(project: string, plan: WorktreePlan, base: string): Promise<CompetitionFile[]> {
  const { changedFiles } = await inspectBaseline(project, plan, base)
  const names = [...new Set(changedFiles.map(checkedName))].sort()
  if (names.length > maxFiles) throw httpError(409, '工作区的改动超过 ' + maxFiles + ' 个文件，请在本地 Git 工作区中查看完整差异。')
  const originals = await baseFiles(plan.path, base, names)
  const files: CompetitionFile[] = []
  let remaining = maxTotalPatchChars
  for (const name of names) {
    const file = await preview(plan.path, name, originals.get(name), remaining)
    if (file) {
      files.push(file)
      remaining -= file.patch.length
    }
  }
  return files
}

export interface CandidateSnapshot {
  hash: string
  baseCommit: string
  files: {
    path: string
    status: 'added' | 'modified' | 'deleted'
    mode: '100644' | '100755'
    hash: string | null
    content: Buffer | null
  }[]
}

const maxCandidateFileBytes = 4 * 1024 * 1024
const maxCandidateBytes = 16 * 1024 * 1024
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export const snapshotLimits = { files: maxFiles, fileBytes: maxCandidateFileBytes, totalBytes: maxCandidateBytes } as const

export function snapshotHash(base: string, files: CandidateSnapshot['files']): string {
  const manifest = files.map(file => [file.path, file.status, file.mode, file.hash])
  return sha256(JSON.stringify([base, manifest]))
}

async function gitLine(cwd: string, ...args: string[]) {
  return new TextDecoder('utf-8', { fatal: true }).decode(await gitObject(cwd, args)).replace(/\r?\n$/, '')
}

export async function readTarget(project: string): Promise<{ branch: string; head: string }> {
  try {
    const canonical = await realpath(project)
    const dotGit = await lstat(path.join(canonical, '.git'))
    if (!path.isAbsolute(project) || path.relative(project, canonical) || (!dotGit.isDirectory() && !dotGit.isFile())
      || path.relative(canonical, await gitLine(canonical, 'rev-parse', '--show-toplevel'))) {
      throw httpError(409, '目标路径不是原项目的 Git 工作树根目录。')
    }
    const ref = await gitLine(canonical, 'symbolic-ref', '--quiet', 'HEAD')
      .catch(() => { throw httpError(409, '目标项目必须位于本地分支，不能使用分离的 HEAD。') })
    if (!ref.startsWith('refs/heads/')) throw httpError(409, '目标项目不在本地分支上。')
    const head = await gitLine(canonical, 'rev-parse', '--verify', 'HEAD^{commit}')
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || ref !== await gitLine(canonical, 'symbolic-ref', '--quiet', 'HEAD')) {
      throw httpError(409, '读取目标项目时分支发生变化，请重新检查。')
    }
    return { branch: ref.slice('refs/heads/'.length), head }
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) throw error
    throw httpError(409, '无法确认目标项目的 Git 工作树和当前提交。')
  }
}

async function candidateIndex(cwd: string, names: Set<string>) {
  // 这些标志会使 status 隐藏磁盘修改。无法证明集合完整时停止，不生成部分快照。
  const bytes = await gitObject(cwd, ['ls-files', '--cached', '--stage', '-v', '-z'], maxCandidateBytes)
  const modes = new Map<string, string>()
  for (const row of new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0')) {
    if (!row) continue
    const match = /^H (100644|100755|120000) [0-9a-f]+ 0\t(.+)$/s.exec(row)
    if (!match) throw httpError(409, '候选工作区存在子模块、索引冲突、跳过检查或稀疏检出，无法生成完整快照。')
    if (names.has(match[2])) modes.set(match[2], match[1])
  }
  return modes
}

async function snapshotOnce(project: string, plan: WorktreePlan, base: string): Promise<CandidateSnapshot> {
  const { changedFiles } = await inspectBaseline(project, plan, base)
  const names = new Set(changedFiles)
  if (names.size > maxFiles) throw httpError(409, '候选快照最多支持 ' + maxFiles + ' 个变更文件。')
  for (const name of names) {
    if (checkedName(name) !== name || name.includes('\ufffd')) throw httpError(409, '候选文件名无法准确读取，或包含嵌套仓库。')
  }
  const paths = [...names].sort()
  const [originals, index, fileMode] = await Promise.all([
    baseFiles(plan.path, base, paths),
    candidateIndex(plan.path, names),
    gitLine(plan.path, 'config', '--type=bool', '--default=true', '--get', 'core.filemode'),
  ])
  const files: CandidateSnapshot['files'] = []
  let remaining = maxCandidateBytes
  for (const name of paths) {
    const original = originals.get(name)
    const disk = await diskFile(plan.path, name, true)
    const originalMode = original?.mode
    if ((originalMode && originalMode !== '100644' && originalMode !== '100755')
      || index.get(name) === '120000' || (disk && disk.kind !== 'regular')) {
      throw httpError(409, '候选快照不支持链接、硬链接、子模块或特殊文件。')
    }
    if (!disk) {
      if (originalMode !== '100644' && originalMode !== '100755') throw httpError(409, '候选文件已消失，无法生成完整快照。')
      files.push({ path: name, status: 'deleted', mode: originalMode, hash: null, content: null })
      continue
    }
    const content = await readRegular(disk, Math.min(remaining, maxCandidateFileBytes))
    if (!content) throw httpError(409, '候选快照单个文件不得超过 4 MiB，文件内容合计不得超过 16 MiB。')
    remaining -= content.byteLength
    // core.filemode=false 时（如常见的 Windows 仓库）由 Git 索引保留可执行位。
    const executable = fileMode === 'true' ? Boolean(disk.mode & 0o100n) : (index.get(name) ?? originalMode) === '100755'
    files.push({ path: name, status: original ? 'modified' : 'added', mode: executable ? '100755' : '100644', hash: sha256(content), content })
  }
  return { hash: snapshotHash(base, files), baseCommit: base, files }
}

export async function captureSnapshot(project: string, plan: WorktreePlan, base: string): Promise<CandidateSnapshot> {
  try {
    // 两次独立枚举并读取完整内容，可识别变更路径不变、字节已被替换的情况。
    const first = await snapshotOnce(project, plan, base)
    const current = await snapshotOnce(project, plan, base)
    if (first.hash !== current.hash) throw httpError(409, '生成快照期间候选文件发生变化，请重新检查。')
    return current
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) throw error
    throw httpError(409, '无法完整读取候选工作区，请检查 Git 索引、文件权限和文件名。')
  }
}
