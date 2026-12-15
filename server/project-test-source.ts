import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstat, realpath} from 'node:fs/promises'
import {dirname, isAbsolute, join, relative} from 'node:path'
import {promisify} from 'node:util'
import {diskFile, gitObject, readRegular, snapshotHash, type CandidateSnapshot} from './competition-diff.ts'
import {httpError} from './http-input.ts'
import {excludeProjectPath, sensitiveContents} from './project-scope.ts'

const execute = promisify(execFile)
const fileLimit = 1024 * 1024, totalLimit = 5 * fileLimit, maxFiles = 256
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const testFile = /^tests\/test_[a-zA-Z0-9_]+\.py$/
const scope = /^(?:dns_rule_engine\/(?:[a-z_]+\.py|web_ui\.html)|prompts\/dns_review_v[12]\.txt|tests\/__init__\.py|config\/[\w.-]+\.json|data\/(?:formal-v1|public|teammate)\/[\w.-]+\.(?:csv|json))$/
const allowed = (name: string) => (testFile.test(name) || scope.test(name)) &&
  name.length <= 240 && !name.includes('/.') && !excludeProjectPath(name)
const invalid = () => new Error()
class Blocked extends Error {}
const tooLarge = () => new Blocked('补测最多读取 256 个文件，每个不能超过 1 MiB，合计不能超过 5 MiB。')

function hasLocalSecret(text: string) {
  // 只在本机额外测试中识别明确的模拟占位值。替换仅用于二次检测，不改写实际运行的文件。
  const checked = text
    .replace(/\bBearer[ \t]+([a-z_-]{13,24})(?=["'])/gi, (raw, value: string) =>
      value.toLowerCase().split(/[-_]/).sort().join(',') === 'secret,test,token' ? 'Bearer' : raw)
    .replace(/([:=]\s*)(["'])([a-z_-]{6,12})\2/gi, (raw, assignment: string, _quote: string, value: string) =>
      /^(?:secret|(?:[a-z]+[-_])*not(?:[-_][a-z]+)+)$/i.test(value) ? assignment + '"example"' : raw)
  return sensitiveContents(Buffer.from(checked))
}

function encode(bytes: Buffer, localTest = false) {
  const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes)
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) throw invalid()
  if (localTest ? hasLocalSecret(text) : sensitiveContents(bytes))
    throw new Blocked('测试所需文件可能包含真实凭据，已停止补测。')
  return bytes.toString('base64')
}

// 只给 Git 发送经过核对的对象编号，批量读取原始 blob。绝不调用检出、文本转换或仓库脚本。
async function blobs(project: string, sizes: Map<string, number>, signal: AbortSignal) {
  if (!sizes.size) return new Map<string, string>()
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  Object.assign(env, {GIT_NO_REPLACE_OBJECTS:'1', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:'', GIT_TERMINAL_PROMPT:'0'})
  const request = execute('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    'cat-file', '--batch'], {cwd:project, env, timeout:15000, signal, windowsHide:true, encoding:'buffer',
    maxBuffer:totalLimit + 128 * maxFiles})
  request.child.stdin?.on('error', () => {})
  request.child.stdin?.end([...sizes.keys()].join('\n') + '\n')
  const {stdout} = await request
  const values = new Map<string, string>()
  let pos = 0
  for (const [id, size] of sizes) {
    const header = Buffer.from(id + ' blob ' + size + '\n')
    if (!stdout.subarray(pos, pos + header.length).equals(header)) throw invalid()
    pos += header.length
    const bytes = stdout.subarray(pos, pos + size)
    const hash = createHash(id.length === 40 ? 'sha1' : 'sha256').update('blob ' + size + '\0').update(bytes).digest('hex')
    if (hash !== id || stdout[pos + size] !== 10) throw invalid()
    values.set(id, encode(bytes))
    pos += size + 1
  }
  if (pos !== stdout.length) throw invalid()
  return values
}

async function assemble(project: string, snapshot: CandidateSnapshot, extras: readonly string[], signal: AbortSignal) {
  const {baseCommit, hash, files} = snapshot
  if (!oid.test(baseCommit) || hash !== snapshotHash(baseCommit, files) || !isAbsolute(project) ||
      dirname(project) === project || relative(project, await realpath(project)) ||
      (await lstat(join(project, '.git'))).isSymbolicLink()) throw invalid()
  if (extras.length) {
    const folder = join(project, 'tests')
    if (!(await lstat(folder)).isDirectory() || relative(folder, await realpath(folder))) throw invalid()
    if (await lstat(join(folder, '.git')).catch((error:NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })) throw invalid()
  }
  if (extras.length > maxFiles) throw tooLarge()
  const untracked = new Set<string>()
  for (const name of extras) {
    if (!testFile.test(name) || !allowed(name) || untracked.has(name.toLowerCase())) throw invalid()
    untracked.add(name.toLowerCase())
  }
  const edits = new Map<string, Buffer>()
  const added = new Set<string>()
  for (const file of files) {
    const name = file.path
    // Python 测试必须保持原版。候选的 JS 测试由单独的页面检查处理，不计入本次用例数量。
    if (!allowed(name)) {
      if (/\.py$/i.test(name) || allowed(name.toLowerCase()) || /(^|\/)\.\.?(\/|$)|[\\:\x00-\x1f]|^\//.test(name)) throw invalid()
      continue
    }
    if (name.startsWith('tests/')) throw new Blocked('这版改过 Python 测试，暂时不能按原来的标准补测。')
    if (edits.has(name) || !file.content || !['100644','100755'].includes(file.mode) ||
        !['modified','added'].includes(file.status) || createHash('sha256').update(file.content).digest('hex') !== file.hash) throw invalid()
    if (file.content.length > fileLimit) throw tooLarge()
    edits.set(name, Buffer.from(file.content))
    if (file.status === 'added') added.add(name)
  }
  signal.throwIfAborted()
  const [tree, index, head, top] = await Promise.all([
    gitObject(project, ['ls-tree','-rlz',baseCommit], 8 * fileLimit),
    gitObject(project, ['ls-files','--cached','-z'], 8 * fileLimit),
    gitObject(project, ['ls-tree','-rz','--name-only','HEAD'], 8 * fileLimit),
    gitObject(project, ['rev-parse','--show-toplevel']),
  ])
  if (relative(project, top.toString('utf8').replace(/\r?\n$/, ''))) throw invalid()
  for (const names of [index, head]) {
    if (names.toString('utf8').split('\0').some(name => untracked.has(name.toLowerCase()))) throw invalid()
  }
  const seen = new Set<string>()
  let total = 0
  function reserve(name: string, size: number) {
    const key = name.toLowerCase()
    if (seen.has(key) || !Number.isSafeInteger(size) || size < 0) throw invalid()
    seen.add(key)
    total += size
    if (seen.size > maxFiles || size > fileLimit || total > totalLimit) throw tooLarge()
  }
  const sizes = new Map<string, number>()
  const originals = new Map<string, string>()
  for (const line of tree.toString('utf8').split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t')
    const name = line.slice(tab + 1)
    if (untracked.has(name.toLowerCase())) throw invalid()
    if (!allowed(name)) {
      if (/^(?:dns_rule_engine|tests)\/.*\.py$/i.test(name) || allowed(name.toLowerCase())) throw invalid()
      continue
    }
    const [mode, type, id, size] = line.slice(0, tab).trim().split(/\s+/)
    if (type !== 'blob' || !oid.test(id) || !['100644','100755'].includes(mode) || added.has(name)) throw invalid()
    const changed = edits.get(name)
    reserve(name, changed?.length ?? Number(size))
    if (!changed) {
      sizes.set(id, Number(size))
      originals.set(name, id)
    }
  }
  const result: Record<string,string> = {}
  for (const [name, bytes] of edits) {
    if (added.has(name)) reserve(name, bytes.length)
    else if (!seen.has(name.toLowerCase())) throw invalid()
    result[name] = encode(bytes)
  }
  // 除了逐项确认的本地测试，其余内容绝不从工作目录读取。
  for (const name of extras) {
    signal.throwIfAborted()
    const file = await diskFile(project, name, true)
    if (file?.kind !== 'regular') throw invalid()
    reserve(name, file.size)
    const bytes = await readRegular(file, fileLimit)
    if (!bytes || bytes.length !== file.size) throw invalid()
    result[name] = encode(bytes, true)
  }
  if (!seen.has('dns_rule_engine/web_ui.html') || !seen.has('dns_rule_engine/__init__.py') ||
      !seen.has('dns_rule_engine/web.py') || ![...seen].some(name => testFile.test(name))) throw invalid()
  signal.throwIfAborted()
  const values = await blobs(project, sizes, signal)
  for (const [name,id] of originals) result[name] = values.get(id)!
  if (Object.keys(result).length !== seen.size) throw invalid()
  return result
}

export async function prepareProjectTests(project: string, snapshot: CandidateSnapshot, extras: readonly string[],
  signal: AbortSignal): Promise<Record<string,string>> {
  try {
    signal.throwIfAborted()
    return await assemble(project, snapshot, [...extras], signal)
  } catch (error) {
    // Git 的错误对象可能携带已读取的字节，绝不向上层透传。
    if (signal.aborted) throw new DOMException('已停止补测。', 'AbortError')
    throw httpError(409, error instanceof Blocked ? error.message : '补测文件不完整、类型不支持或已改变。请重新打开任务核对。')
  }
}
