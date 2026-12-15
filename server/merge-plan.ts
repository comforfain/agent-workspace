import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { MergeFile, MergeOperation, MergePreview } from '../shared/merge.ts'
import { baseFiles, diskFile, gitObject, linePatch, readRegular, readTarget, textLines, type CandidateSnapshot } from './competition-diff.ts'
import { httpError } from './http-input.ts'
import { crlfReader, localGit, type MergeIdentity } from './merge-git.ts'
import { checkoutMarker, endingMap, readMasks, restoreEndings } from './mixed-eol.ts'
import { inspectBase } from './worktrees.ts'

type State = MergeFile['before']
type SnapshotFile = CandidateSnapshot['files'][number]
const maxBytes = 16 * 1024 * 1024
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const blocked = (message: string) => httpError(409, message)
const key = (name: string) => name.normalize('NFC').toLowerCase()

export interface MergePlan {
  preview: MergePreview
  fingerprint: string
  crlfHash?: string
  exactCheckout?: Pick<SnapshotFile, 'path' | 'mode' | 'content'>[]
}

function describe(file: SnapshotFile, original: { content: Buffer; mode: string } | undefined, operation: MergeOperation,
  available: number): MergeFile {
  const old = original?.content ?? null
  const next = file.content
  const state = (content: Buffer | null, mode: string): State => content && { mode, size: content.length, sha256: hash(content) }
  const rollback = operation === 'rollback'
  const [before, after] = rollback ? [next, old] : [old, next]
  const oldMode = original?.mode ?? file.mode
  const result: MergeFile = {
    path: file.path, before: state(before, rollback ? file.mode : oldMode), after: state(after, rollback ? oldMode : file.mode),
    status: before === null ? 'added' : after === null ? 'deleted' : 'modified', patch: '',
  }
  if (before?.equals(after ?? Buffer.alloc(0)) && after !== null) {
    result.patch = '仅文件执行权限发生变化。'
    return result
  }
  if (available <= 0 || Math.max(before?.length ?? 0, after?.length ?? 0) > 128 * 1024) {
    return { ...result, truncated: true, patch: '预览超过大小限制，请核对文件及摘要。' }
  }
  const a = textLines(before ?? Buffer.alloc(0))
  const b = textLines(after ?? Buffer.alloc(0))
  if (!a || !b) return { ...result, binary: true, patch: '二进制或非 UTF-8 文件，请核对文件及摘要。' }
  if (a.length + b.length > 4000) return { ...result, truncated: true, patch: '变更行数超限，请核对文件及摘要。' }
  const patch = !a.length && !b.length ? '空文件。' : linePatch(a, b, file.path, result.status)
  const limit = Math.min(available, 32 * 1024)
  if (patch.length > limit) return { ...result, truncated: true, patch: patch.slice(0, limit) + '\n…' }
  return { ...result, patch }
}

async function present(location: string) {
  try { await lstat(location); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function repositoryChecks(project: string, branch: string, head: string, paths: string[], conflicts: string[]) {
  const current = await readTarget(project)
  if (current.branch !== branch) conflicts.push('目标分支应为 ' + branch + '，当前为 ' + current.branch + '。')
  if (current.head !== head) conflicts.push('目标 HEAD 已改变，当前为 ' + current.head + '。')
  const [dir, direct, root, flags] = await Promise.all([
    localGit(project, ['rev-parse', '--absolute-git-dir']),
    localGit(project, ['symbolic-ref', '--no-recurse', '--quiet', 'HEAD']),
    localGit(project, ['rev-parse', '--show-toplevel']),
    localGit(project, ['config', '--type=bool', '--default=false', '--get', 'core.sparseCheckout']),
  ])
  if (direct !== 'refs/heads/' + current.branch || path.relative(project, root)) {
    conflicts.push('Git 根目录或分支引用发生了重定向，请先检查项目。')
  }
  if (flags === 'true') conflicts.push('暂不支持向稀疏检出工作区合并。')
  const busy = ['index.lock', 'MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_START', 'rebase-apply', 'rebase-merge', 'sequencer']
  for (const marker of busy) {
    if (await present(path.join(dir, marker))) conflicts.push('目标有未完成的 Git 操作（' + marker + '）。')
  }
  // status 可能隐藏 assume-unchanged、稀疏检出与忽略文件，不能把空输出直接视为安全。
  const entries = (await localGit(project, ['ls-files', '-v', '--stage', '-z'])).split('\0').filter(Boolean)
  const tracked = new Map<string, string>()
  function registerPath(name: string) {
    for (let part = name; part !== '.'; part = path.posix.dirname(part)) {
      const normalized = key(part)
      const other = tracked.get(normalized)
      if (other && other !== part) {
        conflicts.push('目标存在大小写或 Unicode 重名路径 ' + other + ' 与 ' + part)
        return
      }
      if (other) return
      tracked.set(normalized, part)
    }
  }
  for (const entry of entries) {
    const name = entry.slice(entry.indexOf('\t') + 1)
    if (!/^H \d+ [0-9a-f]+ 0\t/.test(entry)) {
      conflicts.push('目标索引存在未合并、隐藏修改或稀疏路径，请先核对 ' + name)
      break
    }
    registerPath(name)
  }
  for (const name of paths) registerPath(name)
  const attrs = (await localGit(project, ['check-attr', '-z', '--stdin', 'filter', 'ident', 'working-tree-encoding', 'eol', 'text'],
    paths.join('\0') + '\0')).split('\0')
  for (let i = 0; i + 2 < attrs.length; i += 3) {
    const [name, attribute, value] = attrs.slice(i, i + 3)
    if (value === 'unspecified' || value === 'unset' || attribute === 'text' || (attribute === 'eol' && value === 'lf')) continue
    conflicts.push(name + ' 需要 Git 属性转换（' + attribute + '），无法保证与审核字节一致。')
  }
  try { await inspectBase(project) }
  catch (error) { conflicts.push(error instanceof Error ? error.message : '目标工作区不干净。') }
  return await localGit(project, ['config', '--type=bool', '--default=true', '--get', 'core.filemode']) === 'true'
}

async function diskState(project: string, name: string, expected: State, checkMode: boolean, allowCRLF: boolean) {
  const disk = await diskFile(project, name, true)
  if (!expected) {
    if (disk) throw blocked('目标已有同名文件或目录（包括 Git 忽略项）。')
    return null
  }
  if (!disk || disk.kind !== 'regular') throw blocked('目标文件缺失、被链接替换或不是普通文件。')
  const bytes = await readRegular(disk, maxBytes)
  if (!bytes) throw blocked('目标文件过大，无法完整核对。')
  const sha = hash(bytes)
  if (sha !== expected.sha256 && !(allowCRLF && !bytes.includes(0) &&
    hash(Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')) === expected.sha256)) {
    throw blocked('目标文件内容已发生变化。')
  }
  if (checkMode && Boolean(disk.mode & 0o100n) !== (expected.mode === '100755')) throw blocked('目标文件执行位已变化。')
  return { sha, mode: disk.mode.toString(), endings: sha === expected.sha256 ? '' : endingMap(bytes) }
}

function protectedPath(name: string) {
  return name.split('/').some(part =>
    /^(?:\.git|\.gitattributes|\.gitmodules|\.codex|\.agents|\.gemini|\.claude|\.cursor|\.antigravity|AGENTS\.md|GEMINI\.md|CLAUDE\.md)$/i.test(part))
}

// 预览、点击确认、引用锁内复核统一走此路径。补丁来自基准 Git 对象和验收快照，绝不以旧执行记录代替。
export async function prepareChanges(project: string, identity: MergeIdentity, snapshot: CandidateSnapshot,
  operation: MergeOperation, head: string, restoreHash?: string): Promise<MergePlan> {
  const conflicts: string[] = []
  const names = snapshot.files.map(f => f.path)
  const checkMode = await repositoryChecks(project, identity.branch, head, names, conflicts)
  const original = await baseFiles(project, identity.baseCommit, names)
  const files: MergeFile[] = []
  const actual: Awaited<ReturnType<typeof diskState>>[] = []
  let crlfHash = restoreHash
  let exactCheckout: MergePlan['exactCheckout']
  let budget = 256 * 1024
  let remaining = 32 * 1024 * 1024
  for (const file of snapshot.files) {
    const name = file.path
    const entry = original.get(name)
    if (protectedPath(name)) conflicts.push('禁止自动覆盖 Agent 配置或 Git 控制文件 ' + name)
    if (!!entry !== (file.status !== 'added') || (entry && !['100644', '100755'].includes(entry.mode))) {
      conflicts.push('基准文件类型或变更动作不匹配 ' + name)
      continue
    }
    if (entry && (entry.size > maxBytes || entry.size > remaining)) {
      conflicts.push('基准文件超出完整校验范围 ' + name)
      continue
    }
    const base = entry ? { mode: entry.mode, content: await gitObject(project, ['cat-file', 'blob', entry.oid], maxBytes) } : undefined
    remaining -= base?.content.length ?? 0
    const change = describe(file, base, operation, budget)
    if (change.before && change.after && change.before.mode === change.after.mode && change.before.sha256 === change.after.sha256) {
      conflicts.push('文件未产生有效变更，请检查暂存区 ' + name)
    }
    budget -= change.patch.length
    files.push(change)
    try {
      const disk = await diskState(project, name, change.before, checkMode, operation === 'merge')
      // 文件本身不存在时也检查其父目录，防止新增文件写入嵌套仓库。
      for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) {
        if (await present(path.join(project, parent, '.git'))) throw blocked('路径位于嵌套 Git 仓库中。')
      }
      actual.push(disk)
    } catch (error) {
      conflicts.push(name + ' · ' + (error instanceof Error ? error.message : '无法确认目标文件。'))
    }
  }
  // 保留常规 Windows 检出和已有提交的还原方式。只有混用换行时才另存换行位置。
  if (!conflicts.length && (restoreHash || files.some((f, i) => f.before && f.before.sha256 !== actual[i]?.sha))) {
    let mixed = restoreHash?.startsWith('mixed:')
    if (!mixed) {
      const checkout = await crlfReader(project)
      const versions = []
      for (const [i, file] of files.entries()) {
        const entry = original.get(file.path)
        const version = operation === 'merge' ? file.before : file.after
        if (!entry || !version) continue
        const bytes = await checkout(file.path, entry.oid)
        const sha256 = hash(bytes)
        if (sha256 !== version.sha256) version.checkout = {sha256, size: bytes.length}
        if (operation === 'merge' && actual[i]?.sha !== sha256) mixed = true
        versions.push([file.path, sha256])
      }
      crlfHash = hash(JSON.stringify(versions))
    }
    if (mixed) {
      const masks = restoreHash ? readMasks(restoreHash, files.length) : actual.map(f => f?.endings ?? '')
      const versions = []
      exactCheckout = []
      for (const [i, file] of files.entries()) {
        const entry = original.get(file.path)
        const version = operation === 'merge' ? file.before : file.after
        if (!entry || !version) {
          if (masks[i]) throw blocked('换行记录与文件清单不符，无法撤销。')
          continue
        }
        delete version.checkout
        if (masks[i]) {
          if (entry.mode !== '100644' && entry.mode !== '100755') throw blocked('原文件类型已变，无法撤销。')
          const bytes = restoreEndings(await gitObject(project, ['cat-file', 'blob', entry.oid], maxBytes), masks[i])
          version.checkout = {sha256: hash(bytes), size: bytes.length}
          exactCheckout.push({path: file.path, mode: entry.mode, content: bytes})
        }
        const digest = version.checkout?.sha256 ?? version.sha256
        if (operation === 'merge' && actual[i]?.sha !== digest) throw blocked('没能还原原文件的换行，已停止操作。')
        versions.push([file.path, digest])
      }
      crlfHash = checkoutMarker(versions, masks)
    }
    if (restoreHash && crlfHash !== restoreHash) conflicts.push('原来的换行格式和记录不一致，暂时不能撤销。')
  }
  const preview: MergePreview = { operation, head, files, conflicts, branch: identity.branch, reviewId: identity.reviewId,
    choice: identity.choice, baseCommit: identity.baseCommit, snapshotHash: identity.snapshotHash, id: null, expiresAt: null }
  const location = await realpath(project)
  const fingerprint = hash(JSON.stringify([location, identity, operation, head, actual, checkMode, files]))
  return { preview, fingerprint, crlfHash, exactCheckout }
}

export async function verifyAppliedTree(project: string, commit: string, files: MergeFile[], side: 'before' | 'after' = 'after') {
  const entries = await baseFiles(project, commit, files.map(f => f.path))
  for (const file of files) {
    const expected = file[side]
    const entry = entries.get(file.path)
    if (!expected && !entry) continue
    if (!expected || !entry || entry.mode !== expected.mode || entry.size !== expected.size
      || hash(await gitObject(project, ['cat-file', 'blob', entry.oid], maxBytes)) !== expected.sha256) {
      throw blocked('提交内容与已确认版本不符 ' + file.path)
    }
  }
}

export async function verifyDisk(project: string, files: MergeFile[], side: 'before' | 'after') {
  const mode = await localGit(project, ['config', '--type=bool', '--default=true', '--get', 'core.filemode']) === 'true'
  for (const file of files) {
    const version = file[side]
    const expected = version?.checkout ? { ...version, ...version.checkout } : version
    try { await diskState(project, file.path, expected, mode, false) }
    catch (error) { throw blocked(file.path + ' · ' + (error instanceof Error ? error.message : '无法核对文件。')) }
  }
}

export async function verifyCheckout(project: string, commit: string, files: MergeFile[]) {
  // 先验证暂存区和工作目录，再允许引用事务前移；异常时保留现场供人工核查。
  await localGit(project, ['diff-index', '--cached', '--quiet', commit, '--'])
  await verifyDisk(project, files, 'after')
}
