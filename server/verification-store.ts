import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AcceptanceLane, AcceptanceRun, SnapshotManifest } from '../shared/acceptance.ts'
import { parseSuite, snapshotSource, type CapturedRun } from './acceptance.ts'
import { snapshotHash, snapshotLimits, type CandidateSnapshot } from './competition-diff.ts'
import type { Review } from './competition-store.ts'
import { httpError } from './http-input.ts'

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function checkContents(data: CandidateSnapshot) {
  // 只回读无法发现传入的损坏字节被同摘要的旧 blob 替代。
  if (data.files.some(file => file.status === 'deleted' ? file.content !== null || file.hash !== null
    : !file.content || sha256(file.content) !== file.hash)) throw httpError(409, '候选文件与摘要不一致。')
}

export function checkPaths(files: readonly {path: string}[]) {
  // 读库时重新检查路径，排除 Windows 设备、备用数据流、Git 元数据及大小写别名。
  const paths = new Set<string>()
  for (const { path } of files) {
    const parts = path.normalize('NFC').toLowerCase().split('/')
    if (!path.isWellFormed() || /[\u0000-\u001f\u007f<>:"\\|?*\ufffd]/.test(path)
      || parts.some(p => !p || /[. ]$/.test(p) || /^\.git$|^\.?git~[0-9]+$/.test(p)
        || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/.test(p))) {
      throw httpError(409, '候选快照包含不安全的文件路径。')
    }
    const key = parts.join('/')
    if (paths.has(key)) throw httpError(409, '候选快照存在重名文件。')
    paths.add(key)
  }
  for (const name of paths) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) {
      if (paths.has(name.slice(0, i))) throw httpError(409, '候选快照中的文件与目录路径冲突。')
    }
  }
}

export class VerificationStore {
  private db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  latestId(roundId: string) {
    const row = this.db.prepare('SELECT id FROM acceptance_runs WHERE roundId=? ORDER BY rowid DESC LIMIT 1').get(roundId)
    return row ? String(row.id) : null
  }

  private saveSnapshot(id: string, candidateId: string, executionId: string, recordedAt: string, data: CandidateSnapshot) {
    this.db.prepare('INSERT INTO candidate_snapshots VALUES (?,?,?,?,?,?)')
      .run(id, candidateId, executionId, data.hash, data.baseCommit, recordedAt)
    const blob = this.db.prepare('INSERT INTO snapshot_blobs(hash,content) VALUES (?,?) ON CONFLICT(hash) DO NOTHING')
    const fileRow = this.db.prepare('INSERT INTO snapshot_files VALUES (?,?,?,?,?,?)')
    for (const file of data.files) {
      if (file.content !== null) blob.run(file.hash, file.content)
      fileRow.run(id, file.path, file.status, file.mode, file.hash, file.content?.byteLength ?? 0)
    }
  }

  private manifest(id: string, hash: string, baseCommit: string): SnapshotManifest {
    const files = this.db.prepare('SELECT path,status,mode,hash,size FROM snapshot_files WHERE snapshotId=? ORDER BY rowid')
      .all(id).map(file => ({ ...file })) as SnapshotManifest['files']
    return { id, hash, baseCommit, files }
  }

  // 原版属于首次执行，不产生验收轮次。固定标识也能阻止同一次执行被重复用于修复。
  saveOriginal(candidateId: string, executionId: string, startedAt: string, data: CandidateSnapshot) {
    checkContents(data)
    this.saveSnapshot('original:' + executionId, candidateId, executionId, startedAt, data)
    // 共用的 blob 可能早已存在，必须回读验证后才能允许改写工作区。
    this.original(candidateId, executionId, startedAt, data.baseCommit)
  }

  // 网页复验只保存三份快照，不生成可用于合并的 JavaScript 验收记录。
  saveWebSnapshot(candidateId: string, executionId: string, recordedAt: string, data: CandidateSnapshot) {
    checkContents(data)
    const id = 'web:' + executionId
    this.saveSnapshot(id, candidateId, executionId, recordedAt, data)
    this.readSnapshot(this.manifest(id, data.hash, data.baseCommit))
  }

  webSnapshot(executionId: string, hash: string, baseCommit: string) {
    return this.readSnapshot(this.manifest('web:' + executionId, hash, baseCommit))
  }

  // 优化版不属于 A/B/C 的执行，单独保存文件清单，复用按摘要去重的内容和快照校验。
  saveIteration(id: string, data: CandidateSnapshot): SnapshotManifest {
    checkContents(data)
    const blob = this.db.prepare('INSERT INTO snapshot_blobs(hash,content) VALUES (?,?) ON CONFLICT(hash) DO NOTHING')
    const files = data.files.map(({path, mode, status, hash, content}) => {
      if (content !== null) blob.run(hash, content)
      return {path, mode, status, hash, size: content?.length ?? 0}
    })
    const manifest = {id: 'iteration:' + id, hash: data.hash, baseCommit: data.baseCommit, files}
    this.readSnapshot(manifest)
    return manifest
  }

  iterationSnapshot(id: string, baseCommit: string, manifest: SnapshotManifest) {
    if (manifest?.id !== 'iteration:' + id || manifest.baseCommit !== baseCommit || !Array.isArray(manifest.files)) {
      throw httpError(409, '优化版快照与执行不匹配。')
    }
    return this.readSnapshot(manifest)
  }

  original(candidateId: string, executionId: string, startedAt: string, baseCommit: string) {
    const id = 'original:' + executionId
    const row = this.db.prepare(`SELECT hash FROM candidate_snapshots s
      WHERE s.id=? AND s.candidateId=? AND s.executionId=? AND s.recordedAt=? AND s.baseCommit=?
        AND NOT EXISTS (SELECT 1 FROM acceptance_results r WHERE r.snapshotId=s.id)`)
      .get(id, candidateId, executionId, startedAt, baseCommit)
    if (!row) throw httpError(409, '修复前的快照与原执行不匹配。')
    return this.readSnapshot(this.manifest(id, String(row.hash), baseCommit))
  }

  // 在调用方的事务内同时写入文件字节和对应结果，不把字节发给前端。
  append(roundId: string, { run, snapshots }: CapturedRun) {
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM candidates WHERE roundId=?').get(roundId)!.n
    if (!run.lanes.length || (!run.legacy && run.lanes.length !== count)) {
      throw new Error('验收轮次未覆盖当前全部候选。')
    }
    this.db.prepare('INSERT INTO acceptance_runs(id,roundId,suite,suiteHash,finishedAt,legacy) VALUES (?,?,?,?,?,?)')
      .run(run.id, roundId, JSON.stringify(run.suite), run.suiteHash, run.finishedAt, run.legacy ? 1 : 0)
    for (const lane of run.lanes) {
      const { candidateId, executionId, snapshot, slot, ...result } = lane
      const binding = this.db.prepare(`SELECT c.id, e.id AS executionId FROM candidates c
        JOIN candidate_executions e ON e.candidateId=c.id WHERE c.roundId=? AND c.slot=? ORDER BY e.rowid DESC LIMIT 1`).get(roundId, slot)
      if (!binding || (!run.legacy && (binding.id !== candidateId || binding.executionId !== executionId || (!snapshot && !result.error)))) {
        throw new Error('验收记录与候选执行不匹配。')
      }
      if (snapshot) {
        const data = snapshots.get(snapshot.id)
        if (!data || data.hash !== snapshot.hash || data.baseCommit !== snapshot.baseCommit) throw new Error('验收快照缺失。')
        this.saveSnapshot(snapshot.id, String(binding.id), String(binding.executionId), run.finishedAt, data)
      }
      this.db.prepare('INSERT INTO acceptance_results VALUES (?,?,?,?,?)')
        .run(run.id, binding.id, binding.executionId, snapshot?.id ?? null, JSON.stringify(result))
    }
  }

  read(roundId: string, runId: string): AcceptanceRun | undefined {
    const row = this.db.prepare('SELECT * FROM acceptance_runs WHERE roundId=? AND id=?').get(roundId, runId)
    if (!row) return
    const lanes = this.db.prepare(`SELECT r.*,c.slot,s.hash,s.baseCommit FROM acceptance_results r
      JOIN candidates c ON c.id=r.candidateId LEFT JOIN candidate_snapshots s ON r.snapshotId=s.id
      WHERE r.runId=? ORDER BY c.rowid`).all(runId).map(item => {
      const lane: AcceptanceLane = { ...JSON.parse(String(item.result)), slot: String(item.slot),
        candidateId: String(item.candidateId), executionId: String(item.executionId) }
      if (item.snapshotId) {
        lane.snapshot = this.manifest(String(item.snapshotId), String(item.hash), String(item.baseCommit))
      }
      return lane
    })
    return { id: runId, finishedAt: String(row.finishedAt), suiteHash: String(row.suiteHash),
      suite: JSON.parse(String(row.suite)), lanes, ...(row.legacy ? { legacy: true } : {}) }
  }

  verifiedSnapshot(run: AcceptanceRun, lane: AcceptanceLane): CandidateSnapshot {
    const manifest = lane.snapshot
    if (!manifest || !lane.candidateId || !lane.executionId || /^(original|web):/.test(manifest.id)) {
      throw httpError(409, '候选验收快照缺失或不匹配。')
    }
    // 外键仅分别保证对象存在，仍须核对快照、候选和执行确实属于本轮同一条结果。
    const binding = this.db.prepare(`SELECT 1 FROM acceptance_results r
      JOIN candidate_snapshots s ON s.id=r.snapshotId AND s.candidateId=r.candidateId AND s.executionId=r.executionId
      WHERE r.runId=? AND r.candidateId=? AND r.executionId=? AND s.id=? AND s.recordedAt=?
        AND NOT EXISTS (SELECT 1 FROM acceptance_results other WHERE other.snapshotId=s.id AND other.runId<>r.runId)`)
      .get(run.id, lane.candidateId, lane.executionId, manifest.id, run.finishedAt)
    if (!binding) throw httpError(409, '验收快照与候选执行的关联无效。')
    const suite = parseSuite(run.suite)
    if (sha256(JSON.stringify(suite)) !== run.suiteHash || JSON.stringify(suite) !== JSON.stringify(run.suite)) {
      throw httpError(409, '验收用例与原始摘要不一致。')
    }
    const data = this.readSnapshot(manifest)
    if (sha256(snapshotSource(data, suite.modulePath)) !== lane.sourceHash) throw httpError(409, '验收模块的摘要不一致。')
    return data
  }

  private readSnapshot(manifest: SnapshotManifest): CandidateSnapshot {
    if (!manifest.files.length || manifest.files.length > snapshotLimits.files) {
      throw httpError(409, '候选快照缺失或文件数量异常。')
    }
    checkPaths(manifest.files)
    const files: CandidateSnapshot['files'] = []
    const blob = this.db.prepare('SELECT content FROM snapshot_blobs WHERE hash=? AND length(content)=?')
    let remaining = snapshotLimits.totalBytes
    for (const { path, mode, status, hash, size } of manifest.files) {
      if ((mode !== '100644' && mode !== '100755') || !Number.isSafeInteger(size) || size < 0
        || size > Math.min(remaining, snapshotLimits.fileBytes)) throw httpError(409, '候选快照的文件模式或大小无效。')
      if (status === 'deleted') {
        if (hash !== null || size !== 0) throw httpError(409, '候选快照中的删除记录异常。')
        files.push({ path, mode, status, hash: null, content: null })
        continue
      }
      if ((status !== 'added' && status !== 'modified') || !hash || !/^[a-f0-9]{64}$/.test(hash)) {
        throw httpError(409, '候选快照中的变更类型或摘要无效。')
      }
      const bytes = blob.get(hash, size)?.content
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) throw httpError(409, '候选快照缺少完整文件内容。')
      const content = Buffer.from(bytes)
      if (sha256(content) !== hash) throw httpError(409, '候选快照的文件内容与摘要不一致。')
      files.push({ path, mode, status, hash, content })
      remaining -= size
    }
    const data = { hash: snapshotHash(manifest.baseCommit, files), baseCommit: manifest.baseCommit, files }
    if (data.hash !== manifest.hash) throw httpError(409, '候选快照的摘要不一致。')
    return data
  }

  history(roundId: string) {
    const reviews = this.db.prepare(`SELECT v.* FROM candidate_reviews v JOIN acceptance_runs r ON v.runId=r.id
      WHERE r.roundId=? ORDER BY v.rowid`).all(roundId)
    const latest = new Map(reviews.map(row => [String(row.runId), { ...row } as unknown as Review]))
    return this.db.prepare('SELECT id,finishedAt,suiteHash,legacy FROM acceptance_runs WHERE roundId=? ORDER BY rowid DESC')
      .all(roundId).map(row => {
        const review = latest.get(String(row.id))
        return { id: String(row.id), finishedAt: String(row.finishedAt), suiteHash: String(row.suiteHash),
          legacy: Boolean(row.legacy), ...(review && { review }) }
      })
  }

  reviews(runId: string): Review[] {
    return this.db.prepare('SELECT * FROM candidate_reviews WHERE runId=? ORDER BY rowid').all(runId)
      .map(row => ({ ...row } as unknown as Review))
  }

  appendReview(review: Review) {
    this.db.prepare('INSERT INTO candidate_reviews VALUES (?,?,?,?,?,?,?,?,?)')
      .run(review.id, review.runId, review.choice, review.candidateId, review.snapshotId,
        review.snapshotHash, review.targetBranch, review.targetHead, review.reviewedAt)
  }
}
