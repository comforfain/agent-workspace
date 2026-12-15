import { createHash } from 'node:crypto'
import { baseFiles, gitObject, snapshotHash, type CandidateSnapshot } from './competition-diff.ts'
import { httpError } from './http-input.ts'
import { sensitiveContents } from './project-scope.ts'

const entry = 'dns_rule_engine/web_ui.html'
const modules = ['__init__', 'web', 'pipeline', 'cli', 'calibration', 'comparison', 'config', 'demo', 'engine',
  'features', 'io', 'llm', 'llm_config', 'models', 'provenance', 'reporting', 'storage']
const required = new Set([entry, 'prompts/dns_review_v1.txt', ...modules.map(name => 'dns_rule_engine/' + name + '.py')])
const fileLimit = 128 * 1024
const totalLimit = 1024 * 1024
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const regular = (mode: string) => mode === '100644' || mode === '100755'
const invalid = () => httpError(409, '试运行所需的文件缺失、类型有误或与快照不一致。')
const tooLarge = () => httpError(409, '试运行文件单个不能超过 128 KiB，总计不能超过 1 MiB。')
const invalidText = () => httpError(409, '试运行只支持 UTF-8 文本文件。')

export function isProjectTrialEntry(name: string): boolean {
  return name === entry
}

function encode(bytes: Buffer) {
  if (bytes.includes(0)) throw invalidText()
  try { new TextDecoder('utf-8', {fatal: true}).decode(bytes) }
  catch { throw invalidText() }
  if (sensitiveContents(bytes)) throw httpError(409, '试运行所需文件可能含有凭据，已停止准备。')
  return bytes.toString('base64')
}

// 仅按固定清单装包。未变更文件取自基准提交，绝不遍历工作目录或跟随项目声明的导入。
export async function projectTrialFiles(project: string, snapshot: CandidateSnapshot): Promise<Record<string, string>> {
  const {baseCommit, files, hash} = snapshot
  if (!oid.test(baseCommit) || snapshotHash(baseCommit, files) !== hash) throw invalid()
  const changes = new Map<string, Buffer>()
  for (const file of files) {
    if (!required.has(file.path)) continue
    if (changes.has(file.path) || !regular(file.mode) || !file.content ||
        (file.status !== 'added' && file.status !== 'modified')) throw invalid()
    if (file.content.length > fileLimit) throw tooLarge()
    if (createHash('sha256').update(file.content).digest('hex') !== file.hash) throw invalid()
    changes.set(file.path, Buffer.from(file.content))
  }
  const originals = await baseFiles(project, baseCommit, [...required]).catch(() => { throw invalid() })
  let total = 0
  for (const name of required) {
    const original = originals.get(name)
    if (original && (!regular(original.mode) || !oid.test(original.oid))) throw invalid()
    const size = changes.get(name)?.length ?? original?.size
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw invalid()
    total += size
    if (size > fileLimit || total > totalLimit) throw tooLarge()
  }

  const result: Record<string, string> = {}
  // 同一 Git 对象只读一次，顺序读取以限制同时启动的 Git 进程数。
  const blobs = new Map<string, string>()
  for (const name of required) {
    const changed = changes.get(name)
    if (changed) {
      result[name] = encode(changed)
      continue
    }
    const original = originals.get(name)!
    if (!blobs.has(original.oid)) {
      const bytes = await gitObject(project, ['cat-file', 'blob', original.oid], fileLimit).catch(() => { throw invalid() })
      if (bytes.length !== original.size) throw invalid()
      blobs.set(original.oid, encode(bytes))
    }
    result[name] = blobs.get(original.oid)!
  }
  return result
}
