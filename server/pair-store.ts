import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { pairActive, pairModelRetry, pairStages, type PairRun, type PairStage, type RejectedAttempt } from '../shared/pair.ts'
import type { CandidateSnapshot } from './competition-diff.ts'
import { exportArchive } from './export-archive.ts'
import { httpError } from './http-input.ts'

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const broken = () => httpError(409, '无法核对已有双人协作记录，请保留副本并检查工作台数据目录。')

function checkedDirectory(path: string) {
  try {
    if (!lstatSync(path).isDirectory()) throw broken()
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// 独立于竞赛验收和合并凭证。任务列表仅缓存阶段，打开详情时才读取两轮差异。
export function pairStore(dataDir: string) {
  const root = join(dataDir, 'pairs')
  const stages = new Map<string, PairStage>()
  function directory(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw broken()
    return join(root, id)
  }
  function save(run: PairRun, first = false) {
    const dir = directory(run.taskId)
    if (first) {
      mkdirSync(root, {recursive: true, mode: 0o700})
      if (!checkedDirectory(root)) throw broken()
      // 新任务只允许一个执行者首次占用，即使尚未产生任何代码改动。
      mkdirSync(dir, {mode: 0o700})
    }
    if (!checkedDirectory(root) || !checkedDirectory(dir)) throw broken()
    const temp = join(dir, randomUUID() + '.tmp')
    writeFileSync(temp, JSON.stringify(run), {flag: 'wx', mode: 0o600, flush: true})
    renameSync(temp, join(dir, 'run.json'))
    stages.set(run.taskId, run.stage)
  }
  function retry(run: PairRun, previous: PairRun) {
    // 已持有调度锁。最后一次核对旧记录，失败记录和新执行一起原子保存。
    const saved = get(run.taskId)
    if (!saved || !pairModelRetry(saved) || !isDeepStrictEqual(saved, previous) || saved.id === run.id) {
      throw httpError(409, '任务记录已经变化，请重新查看。')
    }
    const {id, writer, reviewer, startedAt, finishedAt, error} = saved
    if (!finishedAt || !error) throw broken()
    run.rejectedAttempts = [...(saved.rejectedAttempts ?? []), {id, writer, reviewer, startedAt, finishedAt, error}]
    save(run)
  }
  function get(id: string, readOnly = false): PairRun | null {
    const dir = directory(id)
    if (!checkedDirectory(root) || !checkedDirectory(dir)) {
      if (stages.has(id)) throw broken()
      return null
    }
    try {
      const file = join(dir, 'run.json')
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 1024 * 1024) throw broken()
      const run = JSON.parse(readFileSync(file, 'utf8')) as PairRun
      if (run.taskId !== id || !Object.hasOwn(pairStages, run.stage) || !Array.isArray(run.rounds) ||
        run.rounds.length > 2 || !run.writer || !run.reviewer) throw broken()
      if (readOnly) return run
      if (pairActive(run.stage) && !stages.has(id)) {
        run.stage = 'interrupted'
        run.error = '上次工作台关闭时协作尚未结束。已保留工作目录，不会自动再次调用模型。'
        run.finishedAt = new Date().toISOString()
        save(run)
      }
      stages.set(id, run.stage)
      return run
    } catch { throw broken() }
  }
  // 只读取近期的拒绝记录，不恢复执行、不重写历史，也不接触登录凭据。
  function recentRefusals(since: number): RejectedAttempt[] {
    const records: RejectedAttempt[] = []
    if (!checkedDirectory(root)) return records
    for (const dir of readdirSync(root, {withFileTypes:true})) {
      if (!dir.isDirectory() || !/^[a-f0-9-]{36}$/.test(dir.name)) continue
      try {
        if (lstatSync(join(directory(dir.name), 'run.json')).mtimeMs < since) continue
        const run = get(dir.name, true)
        if (!run) continue
        if (pairModelRetry(run) && run.finishedAt && run.error) {
          records.push({id:run.id, writer:run.writer, reviewer:run.reviewer, startedAt:run.startedAt,
            error:run.error, finishedAt:run.finishedAt})
        }
        if (Array.isArray(run.rejectedAttempts)) records.push(...run.rejectedAttempts)
      } catch { /* 单个无法核对的任务不影响其他项目选择模型。 */ }
    }
    return records
  }
  function stage(id: string) {
    try { return stages.get(id) ?? get(id)?.stage }
    catch { return 'interrupted' as const }
  }
  function archive(id: string, snapshot: CandidateSnapshot) {
    const dir = directory(id)
    if (!checkedDirectory(root) || !checkedDirectory(dir)) throw broken()
    const manifest = {
      baseCommit: snapshot.baseCommit, snapshotHash: snapshot.hash,
      files: snapshot.files.map(({path, status, mode, hash}) => ({path, status, mode, hash})),
    }
    // 下载基于已检查的完整快照，不能因随后修复或手工改动而改变。保留 UTF-8 BOM。
    const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
    let bytes: Buffer
    try {
      bytes = exportArchive([
        {path: 'changes.json', content: JSON.stringify(manifest, null, 2)},
        ...snapshot.files.flatMap(file => file.content === null ? [] : [
          {path: 'files/' + file.path, content: decoder.decode(file.content)},
        ]),
      ])
    } catch { throw httpError(409, '有文件无法安全打包，请在 A 的工作目录查看。') }
    const hash = digest(bytes)
    writeFileSync(join(dir, hash + '.zip'), bytes, {flag: 'wx', mode: 0o600, flush: true})
    return hash
  }
  function download(id: string, hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash) || !get(id)?.rounds.some(round => round.archiveHash === hash)) {
      throw httpError(404, '没有找到这版改动。')
    }
    const file = join(directory(id), hash + '.zip')
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw broken()
      const bytes = readFileSync(file)
      if (digest(bytes) !== hash) throw broken()
      return bytes
    } catch { throw broken() }
  }
  return {get, stage, save, retry, recentRefusals, archive, download}
}
