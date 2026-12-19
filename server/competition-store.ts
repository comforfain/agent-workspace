import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { linePatch, textLines, type CandidateSnapshot, type CompetitionFile } from './competition-diff.ts'
import type { AgentBinding } from './agents.ts'
import type { Slot } from './store.ts'
import type { AcceptanceRun } from '../shared/acceptance.ts'
import { cannotRecommend, type AutomaticCheck } from '../shared/automatic.ts'
import { inspectionVersion } from '../shared/preview.ts'
import { recoveryCandidate, recoveryFusion } from '../shared/recovery.ts'
import type { MergeReceipt } from '../shared/merge.ts'
import type { CapturedRun } from './acceptance.ts'
import { atomic, createArenaSchema } from './arena-schema.ts'
import { VerificationStore } from './verification-store.ts'
import { workflowState, passed } from './scheduler.ts'
import { CandidateStore } from './candidate-store.ts'
import { httpError } from './http-input.ts'

export interface LaneResult {
  id: string
  agentId?: string
  slot: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
  startedAt: string
  finishedAt: string | null
  nativeSessionId: string | null
  recoveredFrom?: string
  exitTimedOut?: true
  summary: string
  error: string | null
  files: CompetitionFile[]
  commands: { command: string; exitCode: number }[]
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | null
}
export interface CandidateExecution extends Omit<LaneResult, 'status'> {
  status: LaneResult['status'] | 'verifying' | 'cancelling'
  model: string | null
  reasoningEffort: string | null
}
export interface Candidate {
  id: string
  slot: string
  kind: 'implementation' | 'fusion'
  path: string
  branch: string
  executions: CandidateExecution[]
}
export interface Review {
  id: string
  runId: string
  choice: string
  reviewedAt: string
  candidateId: string | null
  snapshotId: string | null
  snapshotHash: string | null
  targetBranch: string | null
  targetHead: string | null
}
export type FusionOrigin = {
  keepA: string
  keepB: string
  sourceHashes: Record<Slot, string>
} & (
  | { kind?: 'verified'; baseRunId: string; suiteHash: string }
  | { kind: 'web'; baseRunId: null; suiteHash: null; notes?: string }
)
export type WebCheckReport = { checks?: AutomaticCheck[]; version?: string }
export type Fusion = Omit<LaneResult, 'slot' | 'status'> & FusionOrigin & WebCheckReport & {
  id: string
  slot: 'C'
  status: LaneResult['status'] | 'verifying' | 'cancelling'
  path: string
  branch: string
  model: string | null
  reasoningEffort: string | null
  review?: Review
}
export interface Competition {
  merge?: MergeReceipt
  id: string
  taskId: string
  model: string | null
  reasoningEffort: string | null
  handoffRevision: number | null
  startedAt: string
  finishedAt: string | null
  status: LaneResult['status'] | 'cancelling' | 'partial'
  lanes: LaneResult[]
  acceptance?: AcceptanceRun
  fusion?: Fusion
  candidates: Candidate[]
  workflow?: string
  target?: { branch: string; head: string }
  review?: Review
  history?: { id: string; finishedAt: string; suiteHash: string; legacy: boolean; review?: Review }[]
}
type Round = Pick<Competition, 'id' | 'taskId' | 'model' | 'reasoningEffort' | 'handoffRevision' | 'startedAt' | 'finishedAt' | 'status'>
type Target = { branch: string; head: string }
type Workspace = Pick<Candidate, 'slot' | 'path' | 'branch'>

function newExecution(slot: string, startedAt: string,
  { agentId, model, reasoningEffort }: Pick<CandidateExecution, 'agentId' | 'model' | 'reasoningEffort'>): CandidateExecution {
  return {
    id: randomUUID(), slot, agentId, model, reasoningEffort, startedAt, status: 'running', finishedAt: null,
    nativeSessionId: null, summary: '', error: null, files: [], commands: [], usage: null,
  }
}

function finalStatus(lanes: Pick<CandidateExecution, 'status'>[]): Competition['status'] {
  if (lanes.some(lane => lane.status === 'interrupted')) return 'interrupted'
  if (lanes.every(lane => lane.status === 'succeeded')) return 'succeeded'
  if (lanes.some(lane => lane.status === 'succeeded')) return 'partial'
  return lanes.every(lane => lane.status === 'cancelled') ? 'cancelled' : 'failed'
}

function matchesFiles(execution: Pick<LaneResult, 'files'>, snapshot: CandidateSnapshot) {
  const files = new Map(execution.files.map(file => [file.path, file.status]))
  return files.size === snapshot.files.length && snapshot.files.every(file => files.get(file.path) === file.status)
}

function matchesAddedText(execution: CandidateExecution, snapshot: CandidateSnapshot) {
  if (snapshot.files.length !== execution.files.length) return false
  const patches = new Map(execution.files.map(file => [file.path, file.patch]))
  // 旧差异把 CRLF 归一为 LF。这里仅核对可完整还原的新增文本，原始字节从本次复核起固定。
  return snapshot.files.every(file => {
    if (file.status !== 'added' || file.mode !== '100644' || !file.content?.length || file.content.length > 64 * 1024) return false
    const expected = patches.get(file.path)
    if (!expected) return false
    patches.delete(file.path)
    const lines = textLines(file.content)
    return !!lines && lines.length <= 2000 && linePatch([], lines, file.path, 'added') === expected
  })
}

export class CompetitionStore {
  private db: DatabaseSync
  private candidates: CandidateStore
  private verification: VerificationStore
  constructor(db: DatabaseSync) {
    this.db = db
    this.candidates = new CandidateStore(db)
    this.verification = new VerificationStore(db)
    atomic(db, () => {
      createArenaSchema(db)
      this.importExisting()
      // 由独占实例锁的服务恢复未完成记录。不会重新发起旧的外部执行。
      db.prepare(`UPDATE candidate_executions SET status='interrupted',finishedAt=?,
        report=json_set(report,'$.error','工作台意外退出，请先核对工作区及旧进程状态。')
        WHERE finishedAt IS NULL AND status IN ('running','cancelling','verifying')`).run(new Date().toISOString())
      for (const row of db.prepare('SELECT taskId FROM arena_rounds WHERE finishedAt IS NULL').all()) {
        this.finish(this.get(String(row.taskId))!)
      }
    })
  }

  private insertRound(row: Round) {
    this.db.prepare(`INSERT INTO arena_rounds(id,taskId,model,reasoningEffort,handoffRevision,startedAt,finishedAt,status)
      VALUES (?,?,?,?,?,?,?,?)`).run(row.id, row.taskId, row.model, row.reasoningEffort, row.handoffRevision, row.startedAt, row.finishedAt, row.status)
  }

  private workspaces(taskId: string): Workspace[] {
    return this.db.prepare('SELECT slot,path,branch FROM task_workspaces WHERE taskId=? ORDER BY slot').all(taskId) as unknown as Workspace[]
  }

  private addFusion(roundId: string, fusion: Fusion) {
    const { keepA, keepB, sourceHashes } = fusion
    this.candidates.add(roundId, { kind: 'fusion', path: fusion.path, branch: fusion.branch }, fusion,
      fusion.kind === 'web'
        ? { kind: 'web', keepA, keepB, baseRunId: null, sourceHashes, suiteHash: null, notes: fusion.notes }
        : { keepA, keepB, baseRunId: fusion.baseRunId, sourceHashes, suiteHash: fusion.suiteHash })
  }

  private importExisting() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_competitions'").get()) return
    // 只导入一次。保留旧行供核对；历史验收没有当时的字节，不能用今天的文件追认。
    const rows = this.db.prepare(`SELECT old.* FROM task_competitions old
      LEFT JOIN arena_rounds r ON old.id=r.id WHERE r.id IS NULL`).all()
    for (const row of rows) {
      const { laneA, laneB, ...round } = row as unknown as Round & { laneA: string; laneB: string }
      const { acceptance, fusion, ...first } = JSON.parse(laneA) as LaneResult & Pick<Competition,'acceptance'|'fusion'>
      const workspaces = this.workspaces(round.taskId)
      this.insertRound(round)
      for (const lane of [first, JSON.parse(laneB) as LaneResult]) {
        const plan = workspaces.find(w => w.slot === lane.slot)
        if (!plan) throw new Error('旧执行缺少工作区，已终止迁移。')
        this.candidates.add(round.id, { ...plan, kind: 'implementation' },
          { ...lane, id: randomUUID(), model: round.model, reasoningEffort: round.reasoningEffort })
      }
      if (fusion) this.addFusion(round.id, fusion)
      if (acceptance) {
        this.verification.append(round.id, { run: { ...acceptance, legacy: true }, snapshots: new Map() })
        if (fusion?.review && fusion.review.runId === acceptance.id) {
          this.verification.appendReview({ ...fusion.review, candidateId: null, snapshotId: null, snapshotHash: null,
            targetBranch: null, targetHead: null })
        }
      }
    }
  }

  target(taskId: string): Target | undefined {
    const row = this.db.prepare('SELECT branch,head FROM task_targets WHERE taskId=?').get(taskId)
    if (row) return { branch: String(row.branch), head: String(row.head) }
  }

  checkTarget(taskId: string, base: string, current: Target) {
    const saved = this.target(taskId)
    if (current.head !== base || (saved && (saved.branch !== current.branch || saved.head !== current.head))) {
      throw httpError(409, '目标分支或 HEAD 已偏离任务基准，请核对项目后重新操作。')
    }
    if (!saved) this.db.prepare('INSERT INTO task_targets(taskId,branch,head) VALUES (?,?,?)').run(taskId, current.branch, current.head)
  }

  get(taskId: string): Competition | null {
    const row = this.db.prepare('SELECT * FROM arena_rounds WHERE taskId=?').get(taskId) as unknown as Round | undefined
    if (!row) return null
    const candidates = this.candidates.list(row.id)
    const history = this.verification.history(row.id)
    const latest = history[0]
    const acceptance = latest && this.verification.read(row.id, latest.id)
    const target = this.target(taskId)
    // lanes / fusion 是并行实现及融合表单的视图，所有执行的权威记录均以候选 ID 保存。
    const lanes = candidates.filter(c => c.kind === 'implementation').map(c => {
      const { model, reasoningEffort, ...lane } = c.executions.at(-1)!
      return lane as LaneResult
    })
    const combined = candidates.find(c => c.kind === 'fusion')
    const fusion = combined && { ...combined.executions.at(-1)!, ...combined.origin,
      path: combined.path, branch: combined.branch } as Fusion
    const review = !latest?.legacy && !(fusion && fusion.baseRunId === latest?.id) ? latest?.review : undefined
    const record: Competition = { ...row, lanes, candidates, history,
      ...(target && { target }), ...(fusion && { fusion }), ...(acceptance && { acceptance }), ...(review && { review }) }
    record.workflow = workflowState({ task: { status: 'ready' }, competition: record })
    return record
  }

  historyItem(roundId: string, runId: string) {
    const run = this.verification.read(roundId, runId)
    if (!run) throw httpError(404, '本任务没有该轮验收。')
    const reviews = this.verification.reviews(runId)
    return { run, reviews, review: reviews.at(-1) }
  }

  verifiedSnapshot(run:AcceptanceRun, lane:AcceptanceRun['lanes'][number]) {
    return this.verification.verifiedSnapshot(run,lane)
  }

  // 建议只依据当前轮次的已验证快照。原生会话摘要、命令和验收样例均不属于评审输入。
  adviceSnapshots(taskId: string, roundId: string, runId: string) {
    const invalid = () => httpError(409, '各方案需有同一轮完整、有效的验收快照，请先重新验收。')
    try {
      const task = this.db.prepare("SELECT baseCommit FROM tasks WHERE id=? AND status='ready'").get(taskId)
      const record = this.get(taskId)
      const run = record?.acceptance
      if (!task || record?.id !== roundId || !record.finishedAt || record.status !== 'succeeded'
        || !record.target?.branch || record.target.head !== task.baseCommit
        || !run?.finishedAt || run.id !== runId || run.legacy || record.fusion?.baseRunId === run.id
        || record.candidates.length < 2 || record.candidates.length !== run.lanes.length) throw invalid()
      const total = run.suite.cases.length
      if (!run.lanes.some(lane => passed(lane, total))) throw httpError(409, '尚无通过全部验收用例的候选。')
      return record.candidates.map(candidate => {
        const execution = candidate.executions.at(-1)
        const lane = run.lanes.find(l => l.candidateId === candidate.id && l.slot === candidate.slot)
        if (!execution?.finishedAt || execution.status !== 'succeeded' || !lane?.snapshot || lane.error
          || lane.executionId !== execution.id || lane.snapshot.baseCommit !== task.baseCommit
          || lane.results.length !== total || lane.results.some(r => !['passed', 'failed', 'error'].includes(r.status))
          || lane.passed !== lane.results.filter(r => r.status === 'passed').length) throw invalid()
        const snapshot = this.verification.verifiedSnapshot(run, lane)
        return { slot: lane.slot, passed: lane.passed, total, snapshot }
      })
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 409) throw error
      throw invalid()
    }
  }

  reviewedSnapshot(taskId: string, reviewId: string): CandidateSnapshot {
    try {
      return atomic(this.db, () => {
        const task = this.db.prepare("SELECT baseCommit FROM tasks WHERE id=? AND status='ready'").get(taskId)
        const record = this.get(taskId)
        const run = record?.acceptance
        const review = record?.review
        const target = record?.target
        if (!task || !record?.finishedAt || !run?.finishedAt || run.legacy || !review?.id || review.id !== reviewId
          || review.runId !== run.id || review.choice === 'defer' || !review.reviewedAt || !review.candidateId
          || !review.snapshotId || !review.snapshotHash || !target?.branch || review.targetBranch !== target.branch
          || review.targetHead !== target.head || target.head !== task.baseCommit || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(target.head)) {
          throw httpError(409, '当前任务缺少有效的最新审批，或合并目标已变化。')
        }
        // 新增候选、重跑任一路或复验后，旧的选择不能继续代表当前执行集合。
        if (record.candidates.length !== run.lanes.length || record.candidates.some(candidate => {
          const execution = candidate.executions.at(-1)
          return !execution?.finishedAt || !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(execution.status)
            || !run.lanes.some(l => l.candidateId === candidate.id && l.slot === candidate.slot && l.executionId === execution.id)
        })) throw httpError(409, '验收与当前候选执行不一致，请重新验收。')
        const lane = run.lanes.find(l => l.candidateId === review.candidateId && l.slot === review.choice)
        if (!lane?.snapshot || lane.snapshot.id !== review.snapshotId || lane.snapshot.hash !== review.snapshotHash
          || lane.snapshot.baseCommit !== target.head || !passed(lane, run.suite.cases.length)) {
          throw httpError(409, '当前审批与已通过验收的候选快照不一致。')
        }
        return this.verification.verifiedSnapshot(run, lane)
      })
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 409) throw error
      throw httpError(409, '审批或验收记录不完整，无法读取合并快照。')
    }
  }

  create(taskId: string, assignments?: ReadonlyMap<string, AgentBinding>, handoffRevision: number | null = null, plans?: Workspace[], id: string = randomUUID()) {
    const startedAt = new Date().toISOString()
    return atomic(this.db, () => {
      const workspaces = plans ?? this.workspaces(taskId)
      if (!workspaces.length) throw httpError(409, '没有可用的候选工作区。')
      const bindings = workspaces.map(workspace => {
        if (!assignments) return { agentId: 'codex', model: null, reasoningEffort: null }
        const selected = assignments.get(workspace.slot)
        if (!selected) throw httpError(409, '候选缺少已确认的执行配置。')
        return selected
      })
      // 只有各路配置一致时才显示共同的轮次设置，具体配置保存在每条执行记录中。
      const first = bindings[0]
      const common = bindings.every(b => b.agentId === first.agentId && b.model === first.model &&
        b.reasoningEffort === first.reasoningEffort) ? first : undefined
      this.insertRound({ id, taskId, startedAt, handoffRevision, finishedAt: null, status: 'running',
        model: common?.model ?? null, reasoningEffort: common?.reasoningEffort ?? null })
      for (const [index, workspace] of workspaces.entries()) {
        this.candidates.add(id, { ...workspace, kind: 'implementation' }, newExecution(workspace.slot, startedAt, bindings[index]))
      }
      return this.get(taskId)!
    })
  }

  saveExecution(id: string, execution: CandidateExecution | LaneResult) { return this.candidates.update(id, execution) }

  recoverWebPair(record: Competition, snapshots: Map<string, CandidateSnapshot>, checks: AutomaticCheck[]): Competition {
    return this.recoverWeb(record, snapshots, checks, recoveryCandidate)
  }

  recoverWebFusion(record: Competition, snapshots: Map<string, CandidateSnapshot>, checks: AutomaticCheck[]): Competition {
    return this.recoverWeb(record, snapshots, checks, recoveryFusion)
  }

  private recoverWeb(record: Competition, snapshots: Map<string, CandidateSnapshot>, checks: AutomaticCheck[],
    identify: (record: Competition) => Candidate | undefined): Competition {
    return atomic(this.db, () => {
      const stale = () => httpError(409, '本次复核已处理，或任务、检查结果与保留的网页不一致。请刷新后核对。')
      const current = this.get(record.taskId)
      const candidate = current && identify(current)
      if (!current || !candidate || !identify(record) || current.id !== record.id ||
        current.finishedAt !== record.finishedAt || !isDeepStrictEqual(current.target, record.target) ||
        !isDeepStrictEqual(current.fusion, record.fusion) ||
        !isDeepStrictEqual(current.candidates, record.candidates) || !current.target || this.webBase(current.id) !== current.target.head ||
        this.db.prepare('SELECT 1 FROM task_handoffs WHERE taskId=?').get(record.taskId) ||
        snapshots.size !== current.candidates.length || checks.length !== current.candidates.length) throw stale()
      const workspaces = this.workspaces(current.taskId)
      if (workspaces.length !== 2) throw stale()
      const now = new Date().toISOString()
      const fusion = current.fusion
      for (const [i, source] of current.candidates.entries()) {
        const workspace = workspaces[i]
        const snapshot = snapshots.get(source.slot)
        const check = checks[i]
        const execution = source.executions.at(-1)!
        if (source.kind === 'implementation' && (workspace?.slot !== source.slot || workspace.path !== source.path ||
          workspace.branch !== source.branch)) throw stale()
        if (check?.slot !== source.slot || check.ok !== true || !Array.isArray(check.trials) ||
          cannotRecommend(check) || !snapshot || snapshot.baseCommit !== current.target.head) throw stale()
        if (fusion && source.kind === 'implementation') {
          // 融合输入在原始 C 开始时已经冻结，不能用本次读到的文件补写或覆盖。
          const hash = fusion.sourceHashes[source.slot as Slot]
          if (snapshot.hash !== hash || !matchesFiles(execution, snapshot) ||
            !this.db.prepare(`SELECT 1 FROM candidate_snapshots s
              WHERE s.id=? AND s.candidateId=? AND s.executionId=? AND s.recordedAt=? AND s.baseCommit=? AND s.hash=?
                AND NOT EXISTS (SELECT 1 FROM acceptance_results r WHERE r.snapshotId=s.id)`)
              .get('web:' + execution.id, source.id, execution.id, fusion.startedAt, current.target.head, hash) ||
            !isDeepStrictEqual(this.verification.webSnapshot(execution.id, hash, current.target.head), snapshot)) throw stale()
        } else {
          if (!matchesAddedText(execution, snapshot)) throw stale()
          if (!fusion) this.verification.saveOriginal(source.id, execution.id, now, snapshot)
        }
      }
      // 复核不是一次新的模型调用。原始超时、会话及用量只保留在首条执行中。
      const first = candidate.executions[0]
      const local: CandidateExecution & WebCheckReport = {
        ...newExecution(candidate.slot, now, first), recoveredFrom: first.id, status: 'succeeded',
        finishedAt: now, files: first.files, summary: '本机复核通过，沿用原有网页文件，未重新调用模型。'
      }
      if (fusion) {
        if (this.db.prepare('SELECT 1 FROM candidate_snapshots WHERE executionId=?').get(first.id)) throw stale()
        local.checks = checks
        local.version = inspectionVersion(current.candidates.map(c => ({
          candidateId: c.id, executionId: c.kind === 'fusion' ? local.id : c.executions.at(-1)!.id,
          snapshotHash: snapshots.get(c.slot)!.hash,
        })))
        if (!local.version) throw stale()
        this.candidates.beginExecution(candidate.id, local)
        this.verification.saveWebSnapshot(candidate.id, local.id, now, snapshots.get('C')!)
      } else {
        this.candidates.beginExecution(candidate.id, local)
        const result = this.db.prepare(`UPDATE arena_rounds SET status='succeeded',finishedAt=?
          WHERE id=? AND status='partial' AND finishedAt=?`).run(now, current.id, current.finishedAt)
        if (result.changes !== 1) throw stale()
      }
      return this.get(current.taskId)!
    })
  }

  beginRepair(record: Competition, originals: Map<string, CandidateSnapshot>, allowPartial = false): Competition {
    return atomic(this.db, () => {
      const stale = () => httpError(409, '候选或验收记录已变化，无法启动自动修复。')
      const current = this.get(record.taskId)
      const task = this.db.prepare("SELECT baseCommit FROM tasks WHERE id=? AND status='ready'").get(record.taskId)
      const partial = allowPartial && current?.status === 'partial'
      if (!task || !current || current.id !== record.id || (!partial && current.status !== 'succeeded') || !current.finishedAt
        || current.finishedAt !== record.finishedAt || current.acceptance || current.fusion || !current.target?.branch
        || current.target.head !== task.baseCommit || current.target.head !== record.target?.head
        || current.target.branch !== record.target.branch || current.candidates.length !== 2 || record.candidates.length !== 2
        || !originals.size || [...originals.keys()].some(slot => slot !== 'A' && slot !== 'B')) throw stale()
      const workspaces = this.workspaces(current.taskId)
      if (workspaces.length !== 2) throw stale()
      const startedAt = new Date().toISOString()
      const repairs: Candidate[] = []
      for (const candidate of current.candidates) {
        const expected = record.candidates.find(c => c.id === candidate.id)
        const workspace = workspaces.find(w => w.slot === candidate.slot)
        const first = candidate.executions[0]
        const prior = expected?.executions[0]
        if (!workspace || candidate.kind !== 'implementation' || candidate.path !== workspace.path || candidate.branch !== workspace.branch
          || !expected || expected.slot !== candidate.slot || expected.path !== candidate.path || expected.branch !== candidate.branch
          || candidate.executions.length !== 1 || expected.executions.length !== 1 || !first?.finishedAt
          || (first.status !== 'succeeded' && !(partial && first.status === 'failed' && !originals.has(candidate.slot)))
          || !prior || first.id !== prior.id || !first.agentId || first.agentId !== prior.agentId || first.model !== prior.model
          || first.reasoningEffort !== prior.reasoningEffort) throw stale()
        const snapshot = originals.get(candidate.slot)
        if (!snapshot) continue
        if (snapshot.baseCommit !== task.baseCommit || !matchesFiles(first, snapshot)) throw stale()
        this.verification.saveOriginal(candidate.id, first.id, startedAt, snapshot)
        repairs.push(candidate)
      }
      if (repairs.length !== originals.size) throw stale()
      // 两路的原始文件与新执行必须一起提交。只复制原绑定，不复用首轮会话或运行记录。
      for (const { id, slot, executions } of repairs) {
        this.candidates.beginExecution(id, newExecution(slot, startedAt, executions[0]))
      }
      this.db.prepare("UPDATE arena_rounds SET status='running',finishedAt=NULL WHERE id=?").run(current.id)
      return this.get(current.taskId)!
    })
  }

  originalSnapshot(taskId: string, candidateId: string): CandidateSnapshot | undefined {
    return atomic(this.db, () => {
      const row = this.db.prepare(`SELECT r.id, t.baseCommit FROM arena_rounds r JOIN tasks t ON t.id=r.taskId
        JOIN task_targets target ON target.taskId=t.id AND target.head=t.baseCommit
        WHERE r.taskId=? AND t.status='ready'`).get(taskId)
      if (!row) return
      const candidate = this.candidates.list(String(row.id)).find(c => c.id === candidateId)
      if (!candidate || candidate.kind !== 'implementation' || candidate.executions.length < 2) return
      const [first, repair] = candidate.executions
      if (repair.recoveredFrom) return
      if (first.status !== 'succeeded' || !first.finishedAt || !repair.startedAt) {
        throw httpError(409, '无法核对修复前的执行记录。')
      }
      return this.verification.original(candidateId, first.id, repair.startedAt, String(row.baseCommit))
    })
  }

  saveAcceptance(id: string, expectedRunId: string | null, run: AcceptanceRun, snapshots: CapturedRun['snapshots'] = new Map()) {
    return atomic(this.db, () => {
      if (run.legacy || this.verification.latestId(id) !== expectedRunId || !this.db.prepare(
        'SELECT 1 FROM arena_rounds WHERE id=? AND finishedAt IS NOT NULL').get(id)) return false
      if (this.candidates.list(id).some(c => !c.executions.at(-1)?.finishedAt || c.origin?.kind === 'web')) return false
      this.verification.append(id, { run, snapshots })
      return true
    })
  }

  private webBase(id: string) {
    return this.db.prepare(`SELECT t.baseCommit FROM arena_rounds r JOIN tasks t ON r.taskId=t.id
      JOIN task_targets target ON target.taskId=t.id AND target.head=t.baseCommit
      WHERE r.id=? AND t.status='ready' AND target.branch<>''`).get(id)?.baseCommit
  }

  beginFusion(id: string, fusion: Fusion, inputs?: ReadonlyMap<string, CandidateSnapshot>) {
    return atomic(this.db, () => {
      const candidates = this.candidates.list(id)
      if (!this.db.prepare("SELECT 1 FROM arena_rounds WHERE id=? AND status='succeeded' AND finishedAt IS NOT NULL").get(id)
        || this.verification.latestId(id) !== fusion.baseRunId || candidates.some(c => c.kind === 'fusion')) return false
      if (fusion.kind === 'web') {
        const base = this.webBase(id)
        if (!base || inputs?.size !== 2 || candidates.length !== 2 || fusion.baseRunId !== null || fusion.suiteHash !== null
          || fusion.slot !== 'C' || fusion.status !== 'running' || fusion.finishedAt || fusion.checks || fusion.version) return false
        // 全部来源通过校验才落盘；两份输入快照与 C 的执行记录共用事务。
        for (const candidate of candidates) {
          const { slot } = candidate
          const snapshot = inputs.get(candidate.id)
          const execution = candidate.executions.at(-1)
          if ((slot !== 'A' && slot !== 'B') || !execution?.finishedAt || execution.status !== 'succeeded'
            || !snapshot || snapshot.baseCommit !== base || snapshot.hash !== fusion.sourceHashes[slot]
            || !matchesFiles(execution, snapshot)) return false
        }
        for (const candidate of candidates) {
          this.verification.saveWebSnapshot(candidate.id, candidate.executions.at(-1)!.id, fusion.startedAt, inputs.get(candidate.id)!)
        }
      } else if (!fusion.baseRunId || inputs) return false
      this.addFusion(id, fusion)
      return true
    })
  }

  saveFusion(id: string, fusion: Fusion, capture?: CapturedRun | CandidateSnapshot) {
    return atomic(this.db, () => {
      if (this.verification.latestId(id) !== fusion.baseRunId) return false
      if (fusion.kind === 'web') {
        if (capture && 'run' in capture) return false
        if (!capture) {
          if (fusion.checks || fusion.version || fusion.status === 'succeeded') return false
          return this.candidates.update(id, fusion)
        }
        const candidates = this.candidates.list(id)
        const combined = candidates.find(c => c.kind === 'fusion')
        const origin = combined?.origin
        if (!combined || origin?.kind !== 'web' || !fusion.finishedAt || !fusion.checks || fusion.checks.length !== 3
          || fusion.status !== (fusion.checks.some(cannotRecommend) ? 'failed' : 'succeeded')
          || fusion.checks.some((check, i) => check.slot !== candidates[i]?.slot)
          || capture.baseCommit !== this.webBase(id) || !matchesFiles(fusion, capture)) return false
        const version = inspectionVersion(candidates.map(c => ({
          candidateId: c.id, executionId: c.executions.at(-1)!.id,
          snapshotHash: c.kind === 'fusion' ? capture.hash : origin.sourceHashes[c.slot as Slot],
        })))
        if (!version || fusion.version !== version || !this.candidates.update(id, fusion)) return false
        this.verification.saveWebSnapshot(combined.id, fusion.id, fusion.finishedAt, capture)
      } else {
        if (!fusion.baseRunId || (capture && !('run' in capture)) || !this.candidates.update(id, fusion)) return false
        if (capture) this.verification.append(id, capture)
      }
      return true
    })
  }

  review(id: string, expectedReviewId: string | null, review: Review) {
    return atomic(this.db, () => {
      if (this.verification.latestId(id) !== review.runId ||
        (this.verification.reviews(review.runId).at(-1)?.id ?? null) !== expectedReviewId) return false
      const run = this.verification.read(id, review.runId)
      if (!run || run.legacy) return false
      const target = this.db.prepare('SELECT t.* FROM task_targets t JOIN arena_rounds r ON r.taskId=t.taskId WHERE r.id=?').get(id)
      if (!target || target.branch !== review.targetBranch || target.head !== review.targetHead) return false
      const candidates = this.candidates.list(id)
      if (candidates.some(c => !c.executions.at(-1)?.finishedAt || c.origin?.baseRunId === run.id)) return false
      if (review.choice !== 'defer') {
        const lane = run.lanes.find(l => l.candidateId === review.candidateId && l.slot === review.choice)
        const current = candidates.find(c => c.id === review.candidateId)?.executions.at(-1)
        if (!lane?.snapshot || !passed(lane, run.suite.cases.length)
          || !current || current.id !== lane.executionId || lane.snapshot.baseCommit !== target.head
          || lane.snapshot.id !== review.snapshotId || lane.snapshot.hash !== review.snapshotHash) return false
      }
      this.verification.appendReview(review)
      return true
    })
  }

  cancelling(id: string) {
    this.db.prepare("UPDATE arena_rounds SET status='cancelling' WHERE id=? AND status='running'").run(id)
  }

  finish(record: Competition) {
    const executions = this.candidates.list(record.id).filter(c => c.kind === 'implementation').map(c => c.executions.at(-1)!)
    if (!executions.length || executions.some(e => !e.finishedAt)) throw httpError(409, '候选执行尚未全部结束。')
    record.status = finalStatus(executions)
    record.finishedAt = new Date().toISOString()
    this.db.prepare('UPDATE arena_rounds SET status=?,finishedAt=? WHERE id=? AND finishedAt IS NULL')
      .run(record.status, record.finishedAt, record.id)
  }
}
