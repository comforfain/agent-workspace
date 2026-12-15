import { execFile, spawn } from 'node:child_process'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { MergeOperation, MergeReceipt } from '../shared/merge.ts'
import type { CandidateSnapshot } from './competition-diff.ts'
import { readTarget } from './competition-diff.ts'
import { httpError } from './http-input.ts'
import { filterFlags } from './worktrees.ts'

const execute = promisify(execFile)
const flags = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'core.splitIndex=false',
  '-c', 'core.eol=lf']
const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const failure = (reason: string) => httpError(409, reason)
function environment(index?: string) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  return { ...clean, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_EDITOR: 'false', ...(index ? { GIT_INDEX_FILE: index } : {}) }
}

async function localGitBytes(cwd: string, args: string[], input?: string | Buffer, index?: string) {
  try {
    const child = execute('git', [...flags, ...args], { cwd, windowsHide: true, env: environment(index), encoding: 'buffer',
      timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
    child.child.stdin?.on('error', () => {})
    child.child.stdin?.end(input)
    return (await child).stdout
  } catch (error) {
    const message = (error as { stderr?: Buffer }).stderr?.toString().trim().slice(-480)
    throw failure('Git 未完成本地操作。' + (message || '请核对仓库权限和 Git 版本。'))
  }
}

export async function localGit(cwd: string, args: string[], input?: string | Buffer, index?: string) {
  return (await localGitBytes(cwd, args, input, index)).toString('utf8').replace(/\r?\n$/, '')
}

// 只允许 Git 内置的换行转换。外部过滤器与实际检出时一样禁用。
export async function crlfReader(project: string) {
  const options = await filterFlags(project)
  return (name: string, oid: string) => localGitBytes(project, [
    ...options, '-c', 'core.autocrlf=true', 'cat-file', '--filters', '--path=' + name, checkedId(oid),
  ])
}

function checkedId(value: string) {
  if (!oidPattern.test(value)) throw failure('Git 返回的提交或对象标识无效。')
  return value
}

function prefix(taskId: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(taskId)) throw failure('无效的合并任务标识。')
  return 'refs/agent-workspace/' + taskId + '/'
}

// 引用与目标分支由同一个 Git 引用事务记录，重启后可只读恢复，不依赖工作台进程内存。
export async function mergeReceipt(project: string, taskId: string): Promise<MergeReceipt | undefined> {
  const root = prefix(taskId)
  const output = await localGit(project, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', root])
  if (!output) return
  const refs = new Map<string, string>()
  for (const line of output.split('\n')) {
    const [ref, sha, sym] = line.trim().split(' ')
    if (sym || !ref.startsWith(root) || !['merge', 'rollback', 'pending'].includes(ref.slice(root.length))) {
      throw failure('合并记录异常，请检查本地 Git 引用。')
    }
    refs.set(ref.slice(root.length), checkedId(sha))
  }
  const mergeCommit = refs.get('merge') ?? null
  const rollbackCommit = refs.get('rollback') ?? null
  const pendingCommit = refs.get('pending') ?? null
  if ((!mergeCommit && !pendingCommit) || (rollbackCommit && (!mergeCommit || pendingCommit))) {
    throw failure('合并记录不完整，请检查本地 Git 引用。')
  }
  return { mergeCommit, rollbackCommit, pendingCommit,
    status: pendingCommit ? 'interrupted' : rollbackCommit ? 'rolled_back' : 'merged' }
}

export interface MergeIdentity {
  taskId: string
  reviewId: string
  runId: string
  choice: string
  branch: string
  baseCommit: string
  snapshotHash: string
  resultEvidence?: string
}

function subject(identity: MergeIdentity, operation: MergeOperation, crlfHash?: string) {
  const title = (operation === 'merge' ? 'Apply ' : 'Revert ') + (identity.resultEvidence ? 'project result ' : 'reviewed candidate ')
  const checkout = crlfHash ? 'Agent-Workspace-CRLF: ' + crlfHash + '\n' : ''
  return title + identity.choice + '\n\nAgent-Workspace: ' + JSON.stringify(identity) + '\n' + checkout
}

async function verifyMetadata(project: string, identity: MergeIdentity, sha: string, operation: MergeOperation, parent: string) {
  checkedId(sha)
  const raw = await localGit(project, ['cat-file', 'commit', sha])
  const split = raw.indexOf('\n\n')
  const parents = raw.slice(0, split).split('\n').filter(line => line.startsWith('parent '))
  const crlfHash = /\nAgent-Workspace-CRLF: ([0-9a-f]{64}|mixed:[0-9a-f]{64}:[A-Za-z0-9_.-]{1,8192})$/.exec(raw)?.[1]
  if (split < 0 || parents.length !== 1 || parents[0] !== 'parent ' + parent ||
    raw.slice(split + 2) !== subject(identity, operation, crlfHash).trimEnd()) {
    throw failure('本地合并提交无法与当前审批和原始基准对应。')
  }
  return crlfHash
}

// 工作台重启后，外部编辑过的记录不能被标成成功，已完成审批仍应保留供用户排查。
export async function checkedReceipt(project: string, identity: MergeIdentity): Promise<MergeReceipt | undefined> {
  const receipt = await mergeReceipt(project, identity.taskId)
  if (!receipt?.mergeCommit || receipt.pendingCommit) return receipt
  try {
    const crlfHash = await verifyMetadata(project, identity, receipt.mergeCommit, 'merge', identity.baseCommit)
    if (receipt.rollbackCommit) {
      const restored = await verifyMetadata(project, identity, receipt.rollbackCommit, 'rollback', receipt.mergeCommit)
      const trees = await localGit(project, ['rev-parse', identity.baseCommit + '^{tree}', receipt.rollbackCommit + '^{tree}'])
      const [base, result] = trees.split('\n')
      if (crlfHash !== restored || checkedId(base) !== result) throw failure('回退提交与原始基准不符。')
    }
    return receipt
  } catch {
    return { ...receipt, status: 'interrupted' }
  }
}

export async function verifyMergeCommit(project: string, identity: MergeIdentity, sha: string, snapshot: CandidateSnapshot) {
  const crlfHash = await verifyMetadata(project, identity, sha, 'merge', identity.baseCommit)
  // 即使引用被外部改动，也只允许撤销与原审核文件树完全相同的版本。
  const changed = await localGit(project, ['diff-tree', '--no-commit-id', '-r', '--name-only', '-z', '--no-renames', identity.baseCommit, sha])
  const expected = new Set(snapshot.files.map(item => item.path))
  const actual = changed.split('\0').filter(Boolean)
  if (expected.size !== actual.length || actual.some(name => !expected.has(name))) throw failure('本地合并提交的文件范围与审批不符。')
  return crlfHash
}

type TreeFiles = Pick<CandidateSnapshot['files'][number], 'path' | 'content' | 'mode'>[]

// 临时索引完全从基准树和快照构造。始终使用已审核的原始字节，绝不 git add 用户目录或候选目录。
async function localTree(project: string, base: string, files: TreeFiles) {
  const directory = await mkdtempDisposable(join(tmpdir(), 'agent-workspace-index-'))
  try {
    const index = join(directory.path, 'index')
    await localGit(project, ['read-tree', checkedId(base)], undefined, index)
    const entries: string[] = []
    for (const file of files) {
      const oid = file.content === null ? '0'.repeat(base.length)
        : checkedId(await localGit(project, ['hash-object', '-w', '--no-filters', '--stdin'], file.content, index))
      entries.push((file.content === null ? '0' : file.mode) + ' ' + oid + '\t' + file.path + '\0')
    }
    await localGit(project, ['update-index', '-z', '--index-info'], entries.join(''), index)
    return checkedId(await localGit(project, ['write-tree'], undefined, index))
  } finally { await directory.remove() }
}

export async function makeCommit(project: string, identity: MergeIdentity, head: string, operation: MergeOperation,
  snapshot: CandidateSnapshot, crlfHash?: string) {
  const base = checkedId(identity.baseCommit)
  const baseTree = checkedId(await localGit(project, ['rev-parse', base + '^{tree}']))
  const tree = operation === 'merge' ? await localTree(project, base, snapshot.files) : baseTree
  if (operation === 'merge' && tree === baseTree) throw failure('候选快照没有可合并的文件变化。')
  // 不修改用户配置，也不把无人值守的工具调用记在用户身份下。
  const commit = await localGit(project, ['-c', 'user.name=Agent Workspace', '-c', 'user.email=agent-workspace@localhost',
    'commit-tree', tree, '-p', checkedId(head)], subject(identity, operation, crlfHash))
  return checkedId(commit)
}

// 先让 Git 锁定分支并比较旧值，再检查 HEAD 并执行双树快进。读树失败不能覆盖已修改的文件。
async function referenceTransaction(project: string, commands: string, work: (checkLock: () => void) => Promise<void>) {
  const child = spawn('git', [...flags, 'update-ref', '--no-deref', '-m', 'Agent Workspace reviewed change', '--stdin'], {
    cwd: project, windowsHide: true, env: environment(), stdio: 'pipe',
  })
  let output = ''
  let reason = ''
  const ready = Promise.withResolvers<void>()
  const ended = new Promise<number | null>(resolve => {
    child.stderr.on('data', chunk => { reason = (reason + chunk).slice(-500) })
    child.stdout.on('data', chunk => {
      output += chunk
      if (output.includes('prepare: ok')) ready.resolve()
    })
    child.stdin.on('error', () => {})
    child.on('error', error => { reason = error.message })
    child.once('close', code => {
      ready.reject(failure('无法锁定目标分支，请核对 HEAD 及工作区占用。' + reason))
      resolve(code)
    })
  })
  const checkLock = () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) {
      throw failure('Git 引用锁已释放，请人工检查工作区。')
    }
  }
  // 仅在等待取得引用锁时限时。引用锁持有期间，每个 Git 子命令独立限时。
  const timer = setTimeout(() => child.kill(), 30_000)
  child.stdin.write('start\n' + commands + 'prepare\n')
  try {
    await ready.promise
    clearTimeout(timer)
    checkLock()
    await work(checkLock)
    checkLock()
    child.stdin.end('commit\n')
    if (await ended !== 0 || !output.includes('commit: ok')) throw failure('提交引用事务未完成，请检查目标分支。' + reason)
  } catch (error) {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('abort\n')
    await ended
    throw error
  } finally { clearTimeout(timer) }
}

interface CheckoutChecks {
  finalCheck: () => Promise<void>
  beforeWrite: () => Promise<void>
  afterWrite: () => Promise<void>
  restoreCRLF?: boolean
  exactCheckout?: TreeFiles
}

export async function advanceBranch(project: string, identity: MergeIdentity, operation: MergeOperation,
  head: string, commit: string, checks: CheckoutChecks) {
  checkedId(head)
  checkedId(commit)
  const branch = 'refs/heads/' + identity.branch
  await localGit(project, ['check-ref-format', branch])
  const root = prefix(identity.taskId)
  const pending = root + 'pending'
  const options = await filterFlags(project)
  const exact = operation === 'rollback' && checks.exactCheckout?.length
    ? await localTree(project, identity.baseCommit, checks.exactCheckout) : undefined
  // 写入前保留候选提交的指针。若进程意外退出，界面显示待核查状态，绝不自动重放。
  await localGit(project, ['update-ref', '--no-deref', pending, commit, '0'.repeat(commit.length)])
  let touched = false
  try {
    // 同一事务校验另一条回执，阻止其他进程移走合并记录后仍能回退。
    const guard = operation === 'merge' ? 'verify ' + root + 'rollback ' + '0'.repeat(head.length)
      : 'verify ' + root + 'merge ' + head
    const commands = guard + '\nupdate ' + branch + ' ' + commit + ' ' + head + '\n' +
      'create ' + root + operation + ' ' + commit + '\ndelete ' + pending + ' ' + commit + '\n'
    await referenceTransaction(project, commands, async checkLock => {
      await checks.finalCheck()
      checkLock()
      const current = await readTarget(project)
      if (current.head !== head || current.branch !== identity.branch) throw failure('目标分支或提交已变动。')
      // 用户编辑后恢复原文件时索引的 stat 信息仍可能过期。只刷新元数据，不暂存文件内容。
      checkLock()
      await localGit(project, [...options, 'update-index', '--refresh'])
      await localGit(project, ['diff-index', '--cached', '--quiet', head, '--'])
      const read = [...options, '-c', 'core.autocrlf=' + (!exact && operation === 'rollback' && !!checks.restoreCRLF), 'read-tree', '-m', '-u']
      await localGit(project, [...read, '--dry-run', head, exact ?? commit])
      await checks.beforeWrite()
      checkLock()
      touched = true
      await localGit(project, [...read, head, exact ?? commit])
      // 混合换行先按原字节检出，再仅将索引恢复为基准 Git 树。第二步不覆盖磁盘文件。
      if (exact) {
        checkLock()
        await localGit(project, [...options, 'read-tree', '-m', exact, commit])
      }
      await checks.afterWrite()
    })
  } catch (error) {
    if (!touched) {
      await localGit(project, ['update-ref', '--no-deref', '-d', pending, commit])
      throw error
    }
    throw failure('本地合并或回退中断，已保留待核查提交。请对照 Git 状态检查，切勿重复执行。' +
      (error instanceof Error ? error.message : ''))
  }
}
