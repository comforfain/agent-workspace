import type { DatabaseSync } from 'node:sqlite'
import { cannotRecommend, type AutomaticCheck } from '../shared/automatic.ts'
import type { LayoutReport } from '../shared/layout.ts'
import { inspectionVersion } from '../shared/preview.ts'
import type { Recommendation } from '../shared/visual.ts'
import type { WebIteration, WebVersions } from '../shared/web-versions.ts'
import { atomic } from './arena-schema.ts'
import type { CandidateSnapshot } from './competition-diff.ts'
import { httpError } from './http-input.ts'
import { transition } from './scheduler.ts'
import { VerificationStore } from './verification-store.ts'

const stale = () => httpError(409, '网页版本或采纳记录已变化，请刷新后重试。')
const slots = ['A', 'B', 'C']
// 同一版本链既能从人工选择开始，也能从待确认的推荐版开始。带前缀的起点不能充当用户采纳凭证。
const proposalPrefix = 'proposal:'
function baseChoice(choice: string) {
  return choice.startsWith(proposalPrefix) ? choice.slice(proposalPrefix.length) : choice
}
const active = (status: WebIteration['status']) => ['running', 'verifying', 'cancelling'].includes(status)
const passed = (check: AutomaticCheck | undefined, slot: string) => check?.slot === slot && check.ok === true &&
  Array.isArray(check.trials) && !cannotRecommend(check)

type Source = {
  slot: string; candidateId: string; kind: string; executionId: string; snapshotHash: string; baseCommit: string
  startedAt: string; finishedAt: string; recordedAt: string; origin: string; version: string; checks: string
}

export class WebVersionStore {
  private db: DatabaseSync
  private verification: VerificationStore

  constructor(db: DatabaseSync) {
    this.db = db
    this.verification = new VerificationStore(db)
    atomic(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS web_recommendations (
          roundId TEXT PRIMARY KEY REFERENCES arena_rounds(id), version TEXT NOT NULL,
          result TEXT NOT NULL CHECK(json_valid(result))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS web_adoptions (
          roundId TEXT NOT NULL REFERENCES arena_rounds(id), revision INTEGER NOT NULL CHECK(revision>0),
          version TEXT NOT NULL, choice TEXT NOT NULL, hash TEXT NOT NULL, adoptedAt TEXT NOT NULL,
          PRIMARY KEY(roundId,revision)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS web_iterations (
          id TEXT PRIMARY KEY, roundId TEXT NOT NULL, number INTEGER NOT NULL CHECK(number>0),
          revision INTEGER NOT NULL, adoptionRevision INTEGER NOT NULL CHECK(adoptionRevision<revision),
          request TEXT NOT NULL, path TEXT NOT NULL UNIQUE, model TEXT, reasoningEffort TEXT,
          status TEXT NOT NULL CHECK(status IN ('running','verifying','cancelling','succeeded','failed','cancelled','interrupted')),
          startedAt TEXT NOT NULL, finishedAt TEXT, error TEXT,
          report TEXT CHECK(report IS NULL OR json_valid(report)),
          manifest TEXT CHECK(manifest IS NULL OR json_valid(manifest)),
          CHECK((status='succeeded')=(manifest IS NOT NULL)),
          CHECK((status IN ('running','verifying','cancelling'))=(finishedAt IS NULL)),
          UNIQUE(roundId,number), UNIQUE(roundId,revision),
          FOREIGN KEY(roundId,adoptionRevision) REFERENCES web_adoptions(roundId,revision)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS one_web_iteration_per_round ON web_iterations(roundId) WHERE finishedAt IS NULL;
      `)
      db.prepare(`UPDATE web_iterations SET status='interrupted', finishedAt=?, error=? WHERE finishedAt IS NULL`)
        .run(new Date().toISOString(), '工作台已重启，上一次优化已中断。')
    })
  }

  // 校验三版的最新执行、目标和各自的冻结快照。轮次、版本和快照不能跨任务混用。
  private sources(roundId: string, version: string) {
    // C 本机复核只新增一次成功记录。A、B 快照仍绑定原融合的开始时间，C 则绑定复核完成时间。
    const rows = this.db.prepare(`SELECT c.slot, c.id AS candidateId, c.kind, c.origin, e.id AS executionId,
        coalesce(prior.startedAt, e.startedAt) AS startedAt, e.finishedAt, s.recordedAt, s.hash AS snapshotHash, t.baseCommit,
        json_extract(e.report,'$.version') AS version, json_extract(e.report,'$.checks') AS checks
      FROM arena_rounds r JOIN tasks t ON t.id=r.taskId
      JOIN task_targets target ON target.taskId=t.id AND target.head=t.baseCommit AND target.branch<>''
      JOIN candidates c ON c.roundId=r.id
      JOIN candidate_executions e ON e.candidateId=c.id AND e.rowid=(
        SELECT max(last.rowid) FROM candidate_executions last WHERE last.candidateId=c.id)
      LEFT JOIN candidate_executions prior ON c.slot='C' AND prior.candidateId=c.id
        AND prior.id=json_extract(e.report,'$.recoveredFrom') AND prior.rowid<e.rowid
        AND prior.status='failed' AND prior.finishedAt IS NOT NULL
      JOIN candidate_snapshots s ON s.id='web:'||e.id AND s.executionId=e.id AND s.candidateId=c.id AND s.baseCommit=t.baseCommit
      WHERE r.id=? AND t.status='ready' AND r.status='succeeded' AND r.finishedAt IS NOT NULL
        AND e.status='succeeded' AND e.finishedAt IS NOT NULL
        AND (c.slot<>'C' OR (
          (prior.id IS NOT NULL OR json_extract(e.report,'$.recoveredFrom') IS NULL)
          AND (SELECT count(*) FROM candidate_executions allC WHERE allC.candidateId=c.id)
            = CASE WHEN prior.id IS NULL THEN 1 ELSE 2 END))
        AND NOT EXISTS(SELECT 1 FROM acceptance_runs a WHERE a.roundId=r.id)
        AND NOT EXISTS(SELECT 1 FROM acceptance_results a WHERE a.snapshotId=s.id)
      ORDER BY c.slot`).all(roundId) as unknown as Source[]
    const fusion = rows[2]
    if (rows.length !== 3 || fusion.version !== version || inspectionVersion(rows) !== version || rows.some((row, i) =>
      row.slot !== slots[i] || row.kind !== (i === 2 ? 'fusion' : 'implementation') ||
      row.recordedAt !== (i === 2 ? fusion.finishedAt : fusion.startedAt))) throw stale()
    const origin = JSON.parse(fusion.origin)
    const checks: AutomaticCheck[] = JSON.parse(fusion.checks)
    if (origin?.kind !== 'web' || origin.sourceHashes?.A !== rows[0].snapshotHash || origin.sourceHashes?.B !== rows[1].snapshotHash
      || !Array.isArray(checks) || checks.length !== 3 || checks.some((item, i) => !passed(item, slots[i]))) throw stale()
    return rows
  }

  private current(roundId: string, version: string) {
    const adoption = this.db.prepare(`SELECT revision,choice,hash FROM web_adoptions WHERE roundId=? AND version=?
      ORDER BY revision DESC LIMIT 1`).get(roundId, version)
    const rows = this.db.prepare(`SELECT i.id,i.number,i.request,i.status,i.model,i.reasoningEffort,i.error,i.path,
        i.startedAt,i.finishedAt,i.report,i.revision,a.choice AS baseId
      FROM web_iterations i JOIN web_adoptions a ON i.roundId=a.roundId AND i.adoptionRevision=a.revision
      WHERE i.roundId=? AND a.version=? ORDER BY i.number`).all(roundId, version)
    // 排版复查与交互检查共用同一份执行报告，一次事务保存，既有交互结果仍可独立校验。
    const iterations = rows.map(({report, revision, ...row}) => {
      row.baseId = baseChoice(String(row.baseId))
      if (!report) return row
      const {layout, layoutError, recheckedLayout, exitTimedOut, ...check} = JSON.parse(String(report))
      const restored = {...row, check, ...(exitTimedOut === true && {exitTimedOut: true})}
      if (recheckedLayout) return {...restored, layout: recheckedLayout}
      return {...restored, ...(layout && {layout}), ...(layoutError && {layoutError})}
    }) as WebIteration[]
    const revision = Math.max(Number(adoption?.revision ?? 0), Number(rows.at(-1)?.revision ?? 0))
    const result: WebVersions = {revision, iterations}
    if (adoption) {
      const choice = String(adoption.choice)
      if (choice.startsWith(proposalPrefix)) result.proposed = baseChoice(choice)
      else result.adopted = choice
    }
    return {result, adoption}
  }

  get(roundId: string, version: string): WebVersions {
    this.sources(roundId, version)
    return this.current(roundId, version).result
  }

  snapshot(roundId: string, version: string, choice: string): CandidateSnapshot {
    const sources = this.sources(roundId, version)
    const source = sources.find(row => row.slot === choice)
    if (source) return this.verification.webSnapshot(source.executionId, source.snapshotHash, source.baseCommit)
    const row = this.db.prepare(`SELECT i.number,i.report,i.manifest FROM web_iterations i
      JOIN web_adoptions a ON i.roundId=a.roundId AND i.adoptionRevision=a.revision
      WHERE i.roundId=? AND a.version=? AND i.id=? AND i.status='succeeded'`).get(roundId, version, choice)
    if (!row || !passed(JSON.parse(String(row.report)), '优化 ' + row.number)) throw stale()
    return this.verification.iterationSnapshot(choice, sources[0].baseCommit, JSON.parse(String(row.manifest)))
  }

  private idle(roundId: string, version: string, revision: number) {
    const state = this.current(roundId, version)
    if (state.result.revision !== revision || state.result.iterations.some(item => !item.finishedAt)) throw stale()
    return state
  }

  adoptedSnapshot(roundId: string, version: string, revision: number, choice: string) {
    const {result, adoption} = this.idle(roundId, version, revision)
    if (!adoption || result.adopted !== choice) throw stale()
    const snapshot = this.snapshot(roundId, version, choice)
    if (snapshot.hash !== adoption.hash) throw stale()
    return snapshot
  }

  saveProposalLayout(roundId: string, version: string, revision: number, iterationId: string, report: LayoutReport): void {
    atomic(this.db, () => {
      const {result, adoption} = this.idle(roundId, version, revision)
      const latest = result.iterations.at(-1)
      const baseId = result.proposed
      if (!adoption || !baseId || !slots.includes(baseId) || result.adopted || !latest ||
        latest.id !== iterationId || latest.baseId !== baseId || latest.status !== 'succeeded' || latest.error ||
        report.fingerprint !== '' || !['better', 'keep', 'uncertain'].includes(report.verdict) ||
        !report.before?.desktop || !report.after?.desktop) throw stale()
      // 回读两份冻结快照，同时复核来源和优化版的交互检查，不使用当前工作区替代。
      if (this.snapshot(roundId, version, baseId).hash !== adoption.hash ||
        this.snapshot(roundId, version, iterationId).hash === adoption.hash) throw stale()
      // 复查只补充展示依据，保留首次排版、交互结果和用户的选择版本号。
      const saved = this.db.prepare(`UPDATE web_iterations SET report=json_set(report,'$.recheckedLayout',json(?))
        WHERE roundId=? AND id=? AND revision=? AND adoptionRevision=? AND status='succeeded'`)
        .run(JSON.stringify(report), roundId, iterationId, revision, adoption.revision)
      if (saved.changes !== 1) throw stale()
    })
  }

  adopt(roundId: string, version: string, revision: number, choice: string): WebVersions {
    return atomic(this.db, () => {
      this.idle(roundId, version, revision)
      const snapshot = this.snapshot(roundId, version, choice)
      this.db.prepare('INSERT INTO web_adoptions(roundId,revision,version,choice,hash,adoptedAt) VALUES (?,?,?,?,?,?)')
        .run(roundId, revision + 1, version, choice, snapshot.hash, new Date().toISOString())
      return this.current(roundId, version).result
    })
  }

  begin(roundId: string, version: string, revision: number, iteration: WebIteration, proposal = false): WebVersions {
    return atomic(this.db, () => {
      const {id, number, baseId, request, path, model, reasoningEffort, startedAt} = iteration
      if (proposal) {
        this.idle(roundId, version, revision)
        const report = this.recommendation(roundId, version)
        if (revision !== 0 || report?.size !== 'layout' || report.choice !== baseId ||
          (baseId !== 'A' && baseId !== 'B' && baseId !== 'C')) throw stale()
        const screens = report.layouts?.[baseId]
        if (!screens?.desktop?.issues?.length) throw stale()
        const snapshot = this.snapshot(roundId, version, baseId)
        // 推荐起点与第一次优化在同一个事务内保存。按钮采纳会另写一条正式选择。
        this.db.prepare('INSERT INTO web_adoptions(roundId,revision,version,choice,hash,adoptedAt) VALUES (?,?,?,?,?,?)')
          .run(roundId, 1, version, proposalPrefix + baseId, snapshot.hash, startedAt)
        revision = 1
      }
      const {result, adoption} = this.idle(roundId, version, revision)
      if (!adoption || baseId !== (proposal ? result.proposed : result.adopted) ||
        !id || slots.includes(id) || id.startsWith(proposalPrefix) || number !== result.iterations.length + 1 ||
        !request.trim() || !path || !startedAt || iteration.status !== 'running' || iteration.finishedAt !== null ||
        iteration.error !== null || iteration.check || this.snapshot(roundId, version, baseId).hash !== adoption.hash ||
        this.db.prepare('SELECT 1 FROM web_iterations WHERE id=? OR path=?').get(id, path)) throw stale()
      this.db.prepare(`INSERT INTO web_iterations(id, roundId, number, revision, adoptionRevision, request, path,
        model, reasoningEffort, startedAt, status) VALUES (?,?,?,?,?,?,?,?,?,?,'running')`)
        .run(id, roundId, number, revision + 1, adoption.revision, request, path, model, reasoningEffort, startedAt)
      return this.current(roundId, version).result
    })
  }

  update(roundId: string, version: string, iteration: WebIteration, snapshot?: CandidateSnapshot): WebVersions {
    return atomic(this.db, () => {
      const {result, adoption} = this.current(roundId, version)
      const prior = result.iterations.at(-1)
      const {status, check, finishedAt, error, id, baseId, number} = iteration
      if (!prior || !adoption || prior.finishedAt || prior.id !== id || prior.number !== number ||
        prior.baseId !== baseId || baseChoice(String(adoption.choice)) !== baseId || prior.path !== iteration.path ||
        prior.request !== iteration.request || prior.startedAt !== iteration.startedAt || prior.model !== iteration.model ||
        prior.reasoningEffort !== iteration.reasoningEffort || active(status) !== (finishedAt === null) ||
        (status === 'succeeded') !== !!snapshot || (check && check.slot !== '优化 ' + number)) throw stale()
      transition(prior.status, status)
      let manifest = null
      if (snapshot) {
        if (prior.status !== 'verifying' || !passed(check, '优化 ' + number) || error || snapshot.hash === adoption.hash ||
          snapshot.baseCommit !== this.sources(roundId, version)[0].baseCommit) throw stale()
        manifest = JSON.stringify(this.verification.saveIteration(id, snapshot))
      }
      const report = check && {...check, layout: iteration.layout, layoutError: iteration.layoutError, exitTimedOut: iteration.exitTimedOut}
      const saved = this.db.prepare(`UPDATE web_iterations SET status=?,report=?,error=?,finishedAt=?,manifest=?
        WHERE id=? AND roundId=? AND finishedAt IS NULL`).run(status, report ? JSON.stringify(report) : null,
        error, finishedAt, manifest, id, roundId)
      if (saved.changes !== 1) throw stale()
      return this.current(roundId, version).result
    })
  }

  recommendation(roundId: string, version: string): Recommendation | undefined {
    const saved = this.db.prepare('SELECT result FROM web_recommendations WHERE roundId=? AND version=?').get(roundId, version)
    if (!saved) return
    this.sources(roundId, version)
    const result: Recommendation = JSON.parse(String(saved.result))
    if (result.runId === version) return result
  }

  saveRecommendation(roundId: string, version: string, recommendation: Recommendation) {
    atomic(this.db, () => {
      this.sources(roundId, version)
      if (recommendation.runId !== version || (recommendation.choice !== null && !slots.includes(recommendation.choice)) ||
        recommendation.comparison.length !== 3 || recommendation.comparison.some((entry, i) => entry.slot !== slots[i])) throw stale()
      this.db.prepare(`INSERT INTO web_recommendations(roundId,version,result) VALUES (?,?,?)
        ON CONFLICT(roundId) DO UPDATE SET version=excluded.version, result=excluded.result
        WHERE web_recommendations.version<>excluded.version OR web_recommendations.result<>excluded.result`)
        .run(roundId, version, JSON.stringify(recommendation))
    })
  }
}
