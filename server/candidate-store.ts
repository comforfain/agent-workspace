import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Candidate, CandidateExecution, FusionOrigin, LaneResult, WebCheckReport } from './competition-store.ts'
import { transition, type ExecutionStatus } from './scheduler.ts'
import { httpError } from './http-input.ts'

export type StoredCandidate = Candidate & { origin?: FusionOrigin }
type ExecutionReport = Pick<LaneResult, 'agentId' | 'nativeSessionId' | 'summary' | 'error' | 'commands' | 'usage' | 'files' | 'recoveredFrom' | 'exitTimedOut'> & WebCheckReport

function reportOf({ agentId, nativeSessionId, summary, error, files, commands, usage, checks, version, recoveredFrom, exitTimedOut }: ExecutionReport) {
  return JSON.stringify({ agentId: agentId ?? 'codex', nativeSessionId, summary, error, files, commands, usage, checks, version, recoveredFrom, exitTimedOut })
}

export class CandidateStore {
  private db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  add(roundId: string, workspace: Pick<Candidate, 'path' | 'branch' | 'kind'>, execution: CandidateExecution, origin?: FusionOrigin) {
    const id = randomUUID()
    this.db.prepare('INSERT INTO candidates(id,roundId,slot,kind,path,branch,origin) VALUES (?,?,?,?,?,?,?)')
      .run(id, roundId, execution.slot, workspace.kind, workspace.path, workspace.branch, origin ? JSON.stringify(origin) : null)
    this.beginExecution(id, execution)
    return id
  }

  beginExecution(candidateId: string, exec: CandidateExecution) {
    this.db.prepare(`INSERT INTO candidate_executions(id,candidateId,status,startedAt,finishedAt,model,reasoningEffort,report)
      VALUES (?,?,?,?,?,?,?,?)`).run(exec.id, candidateId, exec.status, exec.startedAt, exec.finishedAt,
        exec.model, exec.reasoningEffort, reportOf(exec))
  }

  list(roundId: string): StoredCandidate[] {
    const candidates = new Map<string, StoredCandidate>()
    for (const row of this.db.prepare(`SELECT * FROM candidates WHERE roundId=? ORDER BY rowid`).all(roundId)) {
      candidates.set(String(row.id), {
        id: String(row.id), slot: String(row.slot), kind: row.kind as Candidate['kind'],
        path: String(row.path), branch: String(row.branch), executions: [],
        ...(row.origin ? { origin: JSON.parse(String(row.origin)) } : {}),
      })
    }
    for (const row of this.db.prepare(`SELECT e.* FROM candidate_executions e JOIN candidates c ON c.id=e.candidateId
      WHERE c.roundId=? ORDER BY e.rowid`).all(roundId)) {
      const { report, candidateId, ...execution } = row
      const candidate = candidates.get(String(candidateId))!
      // 适配层引入前的所有执行均由 Codex 创建，只在读取时补充归属。
      candidate.executions.push({ agentId: 'codex', ...JSON.parse(String(report)), ...execution, slot: candidate.slot })
    }
    return [...candidates.values()]
  }

  update(roundId: string, exec: LaneResult | CandidateExecution) {
    if (!exec.id) throw httpError(409, '缺少候选执行标识。')
    const row = this.db.prepare(`SELECT e.status, json_extract(e.report,'$.agentId') AS agentId FROM candidate_executions e JOIN candidates c ON c.id=e.candidateId
      WHERE e.id=? AND c.roundId=? AND c.slot=? AND e.finishedAt IS NULL`).get(exec.id, roundId, exec.slot)
    if (!row || (row.agentId ?? 'codex') !== (exec.agentId ?? 'codex')) return false
    if (row.status !== exec.status) transition(row.status as ExecutionStatus, exec.status)
    return this.db.prepare(`UPDATE candidate_executions SET status=?,finishedAt=?,report=? WHERE id=? AND finishedAt IS NULL`)
      .run(exec.status, exec.finishedAt, reportOf(exec), exec.id).changes === 1
  }
}
