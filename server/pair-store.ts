import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { canResumeReview, canResumeWriter, pairActive, pairModelRetry, pairSaveConflict, pairSaveIssue, pairStages, soloWritten, type PairRun, type PairStage,
  type RejectedAttempt, type ReviewAttempt, type WriterAttempt } from '../shared/pair.ts'
import type { AgentBinding } from './agents.ts'
import type { CandidateSnapshot } from './competition-diff.ts'
import { exportArchive } from './export-archive.ts'
import { httpError } from './http-input.ts'

const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const broken = () => httpError(409, '无法核对已有双人协作记录，请保留副本并检查工作台数据目录。')
class SaveConflict extends Error {}

function checkedDirectory(path: string) {
  try {
    if (!lstatSync(path).isDirectory()) throw broken()
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function sameTemp(path: string, created: BigIntStats) {
  const current = lstatSync(path, {bigint:true})
  return current.isFile() && current.nlink === 1n && current.dev === created.dev && current.ino === created.ino
}

function recordBytes(dir: string) {
  const file = join(dir, 'run.json')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw broken()
  return readFileSync(file)
}

// 普通任务只缓存阶段。执行期间另记上次落盘内容的摘要，仅在收尾失败时暂存本轮结果。
export function pairStore(dataDir: string) {
  const root = join(dataDir, 'pairs')
  const stages = new Map<string, {stage: PairStage; active?: {id:string; hash:string}; pending?: PairRun}>()
  function directory(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw broken()
    return join(root, id)
  }
  function save(run: PairRun, first = false, verify?: () => void) {
    const dir = directory(run.taskId)
    if (first) {
      mkdirSync(root, {recursive: true, mode: 0o700})
      if (!checkedDirectory(root)) throw broken()
      // 新任务只允许一个执行者首次占用，即使尚未产生任何代码改动。
      mkdirSync(dir, {mode: 0o700})
    }
    if (!checkedDirectory(root) || !checkedDirectory(dir)) throw broken()
    const json = JSON.stringify(run)
    if (run.savePending || run.saveConflict || Buffer.byteLength(json) > 1024 * 1024) throw broken()
    const temp = join(dir, randomUUID() + '.tmp')
    // 独占创建成功后才负责清理；同名文件不能碰。
    const fd = openSync(temp, 'wx', 0o600)
    let created: BigIntStats | undefined
    try {
      try {
        created = fstatSync(fd, {bigint:true})
        writeFileSync(fd, json)
        fsyncSync(fd)
      } finally { closeSync(fd) }
      if (!sameTemp(temp, created)) throw broken()
      // 补存时，写入临时文件期间原记录也可能被替换。
      verify?.()
      renameSync(temp, join(dir, 'run.json'))
    } catch (error) {
      try {
        if (created?.ino && sameTemp(temp, created)) unlinkSync(temp)
      } catch { /* 保留原来的失败原因。 */ }
      throw error
    }
    const active = pairActive(run.stage) ? {id:run.id, hash:digest(json)} : undefined
    stages.set(run.taskId, {stage:run.stage, active})
  }
  function saveResult(run: PairRun) {
    const previous = stages.get(run.taskId)?.active
    const dir = directory(run.taskId)
    // 首次收尾和后续补存都必须匹配本次执行最后写入的原始字节。
    const verify = () => {
      try {
        if (previous?.id === run.id && checkedDirectory(root) && checkedDirectory(dir) &&
            digest(recordBytes(dir)) === previous.hash) return
      } catch { /* 无法读取时也保留现状，等待原记录恢复。 */ }
      throw new SaveConflict(pairSaveConflict)
    }
    verify()
    save(run, false, verify)
  }
  function finish(run: PairRun) {
    try { saveResult(run) }
    catch (error) {
      // 执行名额即将释放，不能再把磁盘上的旧阶段当作活跃助手。
      stages.set(run.taskId, {stage: 'interrupted', active: stages.get(run.taskId)?.active, pending: run})
      throw error
    }
  }
  function retry(run: PairRun, previous: PairRun) {
    // 已持有调度锁。最后一次核对旧记录，失败记录和新执行一起原子保存。
    const saved = get(run.taskId)
    if (!saved || !pairModelRetry(saved) || !isDeepStrictEqual(saved, previous) || saved.id === run.id || saved.mode !== run.mode) {
      throw httpError(409, '任务记录已经变化，请重新查看。')
    }
    const {id, writer, reviewer, startedAt, finishedAt, error} = saved
    if (!finishedAt || !error) throw broken()
    run.rejectedAttempts = [...(saved.rejectedAttempts ?? []), {id, writer, reviewer, startedAt, finishedAt, error}]
    save(run)
  }
  function resumeReview(previous: PairRun, id: string, reviewer: AgentBinding) {
    // 核对磁盘上的最后一次执行。新编号使上一次的停止请求不会误停本次检查。
    const saved = get(previous.taskId)
    if (!saved || !canResumeReview(saved) || !isDeepStrictEqual(saved, previous) || id === saved.id) {
      throw httpError(409, '任务记录已经变化，请重新查看。')
    }
    const attempt: ReviewAttempt = {id: saved.id, reviewer: saved.reviewer, stage: saved.stage,
      error: saved.error, startedAt: saved.startedAt, finishedAt: saved.finishedAt}
    const run: PairRun = {id, taskId: saved.taskId, writer: saved.writer, reviewer,
      stage: saved.rounds.length === 2 ? 'rechecking' : 'reviewing', startedAt: new Date().toISOString(),
      writerAttempts: saved.writerAttempts, seedHash: saved.seedHash,
      rounds: saved.rounds, followUp: saved.followUp, rejectedAttempts: saved.rejectedAttempts,
      reviewAttempts: [...(saved.reviewAttempts ?? []), attempt]}
    if (Buffer.byteLength(JSON.stringify(run)) > 1024 * 1024 - 32768) throw httpError(409, '这次任务的记录已满，请保留已有改动。')
    save(run)
    return run
  }
  function resumeWriter(previous: PairRun, id: string, writer: AgentBinding, reviewer: AgentBinding | null,
    snapshot: CandidateSnapshot, seedHash?: string) {
    const saved = get(previous.taskId)
    if (!saved || !canResumeWriter(saved) || !isDeepStrictEqual(saved, previous) || id === saved.id ||
        (saved.mode === 'solo') !== (reviewer === null)) throw httpError(409, '任务记录已经变化，请重新查看。')
    const attempt: WriterAttempt = {id: saved.id, writer: saved.writer, reviewer: saved.reviewer, stage: saved.stage,
      error: saved.error, startedAt: saved.startedAt, finishedAt: saved.finishedAt,
      snapshotHash: snapshot.hash, fileCount: snapshot.files.length}
    const run: PairRun = {id, taskId: saved.taskId, mode: saved.mode, writer, reviewer, seedHash,
      stage: saved.rounds.length ? 'repairing' : 'writing', startedAt: new Date().toISOString(),
      rounds: saved.rounds, followUp: saved.followUp, rejectedAttempts: saved.rejectedAttempts,
      writerAttempts: [...(saved.writerAttempts ?? []), attempt]}
    // 留出下一轮检查和差异的空间，不能在助手动笔后才发现无法记录结果。
    if (Buffer.byteLength(JSON.stringify(run)) > 512 * 1024) throw httpError(409, '任务记录太大，请先保留副本里的改动。')
    if (snapshot.files.length) attempt.archiveHash = archive(saved.taskId, snapshot)
    save(run)
    return run
  }
  function get(id: string, readOnly = false): PairRun | null {
    const state = stages.get(id)
    if (!readOnly && state?.pending) {
      const result = state.pending
      try { saveResult(result) }
      catch (error) {
        if (error instanceof SaveConflict) return {...result, stage:'interrupted', error:pairSaveConflict, savePending:true, saveConflict:true}
        return {...result, stage: 'interrupted', error: pairSaveIssue, savePending: true}
      }
    }
    const dir = directory(id)
    if (!checkedDirectory(root) || !checkedDirectory(dir)) {
      if (stages.has(id)) throw broken()
      return null
    }
    try {
      const run = JSON.parse(recordBytes(dir).toString('utf8')) as PairRun
      if (run.taskId !== id || run.savePending !== undefined || run.saveConflict !== undefined ||
          !Object.hasOwn(pairStages, run.stage) || !Array.isArray(run.rounds) ||
        run.rounds.length > 2 || !run.writer) throw broken()
      if (run.reviewAttempts !== undefined && (run.mode || !Array.isArray(run.reviewAttempts) ||
          run.reviewAttempts.some(item => !item?.id || !item.reviewer || !item.finishedAt ||
            !['failed','interrupted','cancelled'].includes(item.stage)))) throw broken()
      if (run.writerAttempts !== undefined && (!Array.isArray(run.writerAttempts) ||
          run.writerAttempts.some(item => !item?.id || !item.writer || !item.finishedAt ||
            (run.mode === 'solo' ? item.reviewer !== null : !item.reviewer) ||
            !['failed','interrupted','cancelled'].includes(item.stage) || !/^[a-f0-9]{64}$/.test(item.snapshotHash) ||
            !Number.isSafeInteger(item.fileCount) || item.fileCount < 0 ||
            (item.fileCount === 0 ? item.archiveHash !== undefined : !/^[a-f0-9]{64}$/.test(item.archiveHash ?? ''))))) throw broken()
      if (run.mode === 'solo') {
        if (run.reviewer !== null || (run.stage === 'written' ? !soloWritten(run) :
          run.rounds.length || !['writing', 'cancelling', 'cancelled', 'failed', 'interrupted'].includes(run.stage))) throw broken()
      } else if (run.mode !== undefined || !run.reviewer || run.stage === 'written') throw broken()
      if (readOnly) return run
      if (pairActive(run.stage) && !stages.has(id)) {
        run.stage = 'interrupted'
        run.error = '上次工作台关闭时协作尚未结束。已保留工作目录，不会自动再次调用模型。'
        run.finishedAt = new Date().toISOString()
        save(run)
      }
      if (!pairActive(run.stage)) stages.set(id, {stage: run.stage})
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
    try { return stages.get(id)?.stage ?? get(id)?.stage }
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
    try { writeFileSync(join(dir, hash + '.zip'), bytes, {flag: 'wx', mode: 0o600, flush: true}) }
    catch (error) {
      // 同一份草稿可能再次中断，也可能恰好就是最终交付。只复用字节完全一致的归档。
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !readArchive(id, hash).equals(bytes)) throw broken()
    }
    return hash
  }
  function download(id: string, hash: string) {
    const run = get(id)
    if (!/^[a-f0-9]{64}$/.test(hash) || (!run?.rounds.some(round => round.archiveHash === hash) &&
        !run?.writerAttempts?.some(item => item.archiveHash === hash))) {
      throw httpError(404, '没有找到这版改动。')
    }
    return readArchive(id, hash)
  }
  function readArchive(id: string, hash: string) {
    const file = join(directory(id), hash + '.zip')
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw broken()
      const bytes = readFileSync(file)
      if (digest(bytes) !== hash) throw broken()
      return bytes
    } catch { throw broken() }
  }
  return {get, stage, save, finish, retry, resumeReview, resumeWriter, recentRefusals, archive, download}
}
