import type { DatabaseSync } from 'node:sqlite'

export function atomic<T>(db: DatabaseSync, work: () => T): T {
  if (db.isTransaction) return work()
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = work()
    db.exec('COMMIT')
    return value
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// 候选、执行、快照、验收、人工意见各自独立。槽位仅用于显示，数据库关联统一使用 ID。
export function createArenaSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_targets (
      taskId TEXT PRIMARY KEY REFERENCES tasks(id), branch TEXT NOT NULL, head TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS arena_rounds (
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL UNIQUE REFERENCES tasks(id), model TEXT, reasoningEffort TEXT,
      handoffRevision INTEGER, startedAt TEXT NOT NULL, finishedAt TEXT, status TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS candidates (
      id TEXT PRIMARY KEY, roundId TEXT NOT NULL REFERENCES arena_rounds(id), slot TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('implementation','fusion')), path TEXT NOT NULL, branch TEXT NOT NULL,
      origin TEXT CHECK(origin IS NULL OR json_valid(origin)), UNIQUE(roundId,slot)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS candidate_executions (
      id TEXT PRIMARY KEY, candidateId TEXT NOT NULL REFERENCES candidates(id),
      status TEXT NOT NULL CHECK(status IN ('running','cancelling','verifying','failed','cancelled','succeeded','interrupted')),
      startedAt TEXT NOT NULL, finishedAt TEXT, model TEXT, reasoningEffort TEXT,
      report TEXT NOT NULL CHECK(json_valid(report))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS executions_by_candidate ON candidate_executions(candidateId);
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_execution_per_candidate ON candidate_executions(candidateId) WHERE finishedAt IS NULL;
    CREATE TABLE IF NOT EXISTS candidate_snapshots (
      id TEXT PRIMARY KEY, candidateId TEXT NOT NULL REFERENCES candidates(id),
      executionId TEXT NOT NULL REFERENCES candidate_executions(id), hash TEXT NOT NULL,
      baseCommit TEXT NOT NULL, recordedAt TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS snapshot_blobs (
      hash TEXT PRIMARY KEY, content BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS snapshot_files (
      snapshotId TEXT NOT NULL REFERENCES candidate_snapshots(id), path TEXT NOT NULL,
      status TEXT NOT NULL, mode TEXT NOT NULL, hash TEXT REFERENCES snapshot_blobs(hash),
      size INTEGER NOT NULL, PRIMARY KEY(snapshotId,path)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS acceptance_runs (
      id TEXT PRIMARY KEY, roundId TEXT NOT NULL REFERENCES arena_rounds(id),
      suite TEXT NOT NULL CHECK(json_valid(suite)), suiteHash TEXT NOT NULL, finishedAt TEXT NOT NULL,
      legacy INTEGER NOT NULL CHECK(legacy IN (0,1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS acceptance_by_round ON acceptance_runs(roundId);
    CREATE TABLE IF NOT EXISTS acceptance_results (
      runId TEXT NOT NULL REFERENCES acceptance_runs(id), candidateId TEXT NOT NULL REFERENCES candidates(id),
      executionId TEXT NOT NULL REFERENCES candidate_executions(id), snapshotId TEXT REFERENCES candidate_snapshots(id),
      result TEXT NOT NULL CHECK(json_valid(result)), PRIMARY KEY(runId,candidateId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS candidate_reviews (
      id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES acceptance_runs(id), choice TEXT NOT NULL,
      candidateId TEXT REFERENCES candidates(id), snapshotId TEXT REFERENCES candidate_snapshots(id),
      snapshotHash TEXT, targetBranch TEXT, targetHead TEXT, reviewedAt TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reviews_by_run ON candidate_reviews(runId);
  `)
}
