import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { TaskStore, type TaskStatus } from './task-store.ts';
import { CompetitionStore } from './competition-store.ts';
import { WebVersionStore } from './web-version-store.ts';

export type Slot = 'A' | 'B';
export type FinishStatus = 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type EventKind = 'user' | 'assistant' | 'tool' | 'info' | 'error';

export interface Project {
  id: string;
  name: string;
  path: string;
}

function projectKey(projectPath: string) {
  return process.platform === 'win32' ? projectPath.toLowerCase() : projectPath;
}

export interface Session {
  id: string;
  projectId: string;
  title: string;
  slot: Slot;
  status: 'idle' | 'running' | FinishStatus;
  nativeSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Event {
  id: number;
  sessionId: string;
  runId: string;
  kind: EventKind;
  text: string;
  slot?: Slot;
  createdAt: string;
}

export const discussionPrefix = 'discussion:';

export class StoreError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'StoreError';
    this.statusCode = statusCode;
  }
}

const selectSession = `
  SELECT s.id, s.projectId, s.title, s.slot, COALESCE(r.status, 'idle') AS status,
         s.nativeSessionId, s.createdAt, s.updatedAt
    FROM sessions AS s LEFT JOIN runs AS r ON r.id = s.latestRunId`;

export class Store {
  private db: DatabaseSync;
  readonly tasks: TaskStore;
  readonly competitions: CompetitionStore;
  readonly webVersions: WebVersionStore;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY, path TEXT NOT NULL, pathKey TEXT NOT NULL UNIQUE, name TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
          slot TEXT NOT NULL CHECK (slot IN ('A','B')), nativeSessionId TEXT UNIQUE,
          latestRunId TEXT REFERENCES runs(id), createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id),
          status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled','interrupted')),
          startedAt TEXT NOT NULL, finishedAt TEXT
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS one_running_per_session ON runs(sessionId) WHERE status = 'running';
        CREATE INDEX IF NOT EXISTS runs_per_session ON runs(sessionId);
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL CHECK (kind IN ('user','assistant','tool','info','error')),
          text TEXT NOT NULL, createdAt TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS events_per_run ON events(runId);
      `);
      this.tasks = new TaskStore(this.db);
      this.competitions = new CompetitionStore(this.db);
      this.webVersions = new WebVersionStore(this.db);
      // 调用方持有此数据库的服务实例锁。上一次服务遗留的执行只能标为中断。
      this.transaction(() => {
        const runs = this.db.prepare("SELECT id, sessionId FROM runs WHERE status = 'running'").all();
        for (const run of runs) {
          this.completeRun(String(run.sessionId), String(run.id), 'interrupted', '服务已重启，上一次执行已中断。');
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  listProjects(): Project[] {
    return this.db.prepare('SELECT id, name, path FROM projects ORDER BY rowid').all() as unknown as Project[];
  }

  // 与 CompetitionStore.get 一样，只认最新一轮的选择。生成 C 之前的选版不能算作本轮决定。
  listRoundSummaries(projectId: string) {
    return this.db.prepare(`SELECT t.id taskId, r.id roundId, r.status, v.choice, e.status fusionStatus,
        (SELECT w.version FROM web_adoptions w WHERE w.roundId=r.id ORDER BY w.revision DESC LIMIT 1) webVersion
      FROM tasks t JOIN arena_rounds r ON r.taskId=t.id
      LEFT JOIN candidates c ON c.roundId=r.id AND c.slot='C'
      LEFT JOIN candidate_executions e ON e.rowid=(
        SELECT max(rowid) FROM candidate_executions WHERE candidateId=c.id)
      LEFT JOIN acceptance_runs a ON a.rowid=(
        SELECT max(rowid) FROM acceptance_runs WHERE roundId=r.id)
      LEFT JOIN candidate_reviews v ON a.legacy=0 AND json_extract(c.origin,'$.baseRunId') IS NOT a.id
        AND v.rowid=(SELECT max(rowid) FROM candidate_reviews WHERE runId=a.id)
      WHERE t.projectId=? AND t.status='ready' AND r.finishedAt IS NOT NULL`).all(projectId) as unknown as {
      taskId:string; roundId:string; status:string; choice:string|null; fusionStatus:string|null; webVersion:string|null;
    }[];
  }

  getProject(id: string): Project | undefined {
    return this.db.prepare('SELECT id, name, path FROM projects WHERE id = ?').get(id) as unknown as Project | undefined;
  }

  getProjectByPath(canonicalPath: string): Project | undefined {
    return this.db.prepare('SELECT id, name, path FROM projects WHERE pathKey = ?')
      .get(projectKey(path.resolve(canonicalPath))) as unknown as Project | undefined;
  }

  hasRunningSession(id: string) {
    return !!this.db.prepare(`SELECT 1 FROM sessions s JOIN runs r ON r.sessionId=s.id
      WHERE s.projectId=? AND r.status='running' LIMIT 1`).get(id);
  }

  projectActivity(id: string) {
    const sessions = Number(this.db.prepare('SELECT count(*) AS total FROM sessions WHERE projectId=?').get(id)!.total);
    const running = this.hasRunningSession(id);
    const tasks = this.db.prepare(`SELECT id, baseCommit, status, title, createdAt FROM tasks
      WHERE projectId=? ORDER BY createdAt DESC, rowid DESC`).all(id) as unknown as
      {id:string; baseCommit:string; status:TaskStatus; title:string; createdAt:string}[];
    return {running, sessions, tasks};
  }

  projectCopies(id: string, taskId?: string) {
    // A、B 在任务与候选表都可能有记录，先按完整位置去重。网页优化版保留独立编号和原任务编号。
    return this.db.prepare(`WITH history AS (
        SELECT t.id taskId, t.baseCommit, r.id roundId FROM tasks t
        LEFT JOIN arena_rounds r ON r.taskId=t.id WHERE t.projectId=?${taskId === undefined ? '' : ' AND t.id=?'}),
      copies AS (
        SELECT h.taskId, h.taskId id, w.slot, w.path, w.branch, h.baseCommit, NULL iteration
          FROM history h JOIN task_workspaces w ON w.taskId=h.taskId
        UNION SELECT h.taskId, h.taskId, c.slot, c.path, c.branch, h.baseCommit, NULL
          FROM history h JOIN candidates c ON c.roundId=h.roundId
        UNION SELECT h.taskId, i.id, 'web', i.path, 'agent-workspace/'||i.id||'/web', h.baseCommit, i.number
          FROM history h JOIN web_iterations i ON i.roundId=h.roundId)
      SELECT c.*, w.sessionId FROM copies c LEFT JOIN task_workspaces w
        ON w.taskId=c.taskId AND w.slot=c.slot AND w.path=c.path
      ORDER BY c.taskId,c.slot,c.iteration,c.path,c.branch`).all(...(taskId === undefined ? [id] : [id,taskId])) as unknown as
      {taskId:string; id:string; slot:Slot | 'C' | 'web'; path:string; branch:string; baseCommit:string;
        sessionId:string|null; iteration:number|null}[];
  }

  projectBindings(id: string) {
    return {...this.projectActivity(id), copies:this.projectCopies(id)};
  }

  relinkProject(project: Project, target: string, expected: ReturnType<Store['projectBindings']>): Project {
    if (!path.isAbsolute(target) || path.resolve(target) !== target) throw new StoreError(400, '请核对项目位置。');
    // 文件检查不能占住数据库。检查结束后在同一次事务里复核原登记和所有任务绑定，再更新一行。
    return this.transaction(() => {
      if (expected.running || this.getProject(project.id)?.path !== project.path ||
          !isDeepStrictEqual(this.projectBindings(project.id), expected)) {
        throw new StoreError(409, '项目位置或任务已变化，请重新检查后再确认。');
      }
      if (this.getProjectByPath(target)) throw new StoreError(409, '新位置已添加到工作台，请核对项目列表。');
      this.db.prepare('UPDATE projects SET path=?, pathKey=?, name=? WHERE id=?')
        .run(target, projectKey(target), path.basename(target), project.id);
      return this.getProject(project.id)!;
    });
  }

  addProject(canonicalPath: string, options?: {requireNew: boolean}): Project {
    if (!path.isAbsolute(canonicalPath)) throw new StoreError(400, '项目需要使用绝对路径。');
    const projectPath = path.resolve(canonicalPath);
    const key = projectKey(projectPath);
    const inserted = this.db.prepare(`INSERT INTO projects(id, path, pathKey, name) VALUES (?, ?, ?, ?)
        ON CONFLICT(pathKey) DO NOTHING`).run(randomUUID(), projectPath, key, path.basename(projectPath) || projectPath);
    // 同时打开同一空目录时，只有首次登记可走新建流程。明确选择已有项目后仍能继续使用。
    if (options?.requireNew && !inserted.changes) {
      throw new StoreError(409, '这个文件夹已经添加到工作台。可以继续已有项目，或重新选择空文件夹。');
    }
    return this.getProjectByPath(projectPath)!;
  }

  listSessions(): Session[] {
    return this.db.prepare(`${selectSession} ORDER BY s.updatedAt DESC, s.rowid DESC`).all() as unknown as Session[];
  }

  getSession(id: string): Session | undefined {
    return this.db.prepare(`${selectSession} WHERE s.id = ?`).get(id) as unknown as Session | undefined;
  }

  createSession(projectId: string, slot: Slot, title: string): Session {
    if (!this.getProject(projectId)) throw new StoreError(404, '找不到项目。');
    if ((slot !== 'A' && slot !== 'B') || !title.trim()) throw new StoreError(400, '会话名称或编号无效。');
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO sessions(id, projectId, slot, title, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, projectId, slot, title.trim(), now, now);
    return this.getSession(id)!;
  }

  listEvents(sessionId: string): Event[] {
    const events = this.db.prepare(`SELECT e.id, r.sessionId, e.runId, e.kind, e.text, e.createdAt
      FROM runs r JOIN events e ON e.runId = r.id WHERE r.sessionId = ? ORDER BY e.id`).all(sessionId) as unknown as Event[];
    return events.map(event => {
      if (!event.runId.startsWith(discussionPrefix) || event.kind === 'user') return event;
      const {text, slot} = JSON.parse(event.text);
      return {...event, text, ...(slot && {slot})};
    });
  }

  workspaceSession(taskId: string, slot: Slot): Session & { workspacePath: string } {
    return this.transaction(() => {
      const task = this.tasks.get(taskId);
      if (!task) throw new StoreError(404, '找不到协作任务。');
      const workspace = task.workspaces.find(item => item.slot === slot);
      if (task.status !== 'ready' || !workspace) throw new StoreError(409, '请先批准并创建工作区。');
      if (workspace.sessionId) return { ...this.getSession(workspace.sessionId)!, workspacePath: workspace.path };
      const session = this.createSession(task.projectId, slot, task.title + ' · ' + slot);
      this.tasks.bindSession(taskId, slot, session.id);
      return { ...session, workspacePath: workspace.path };
    });
  }

  private insertEvent(sessionId: string, runId: string, kind: EventKind, text: string, createdAt: string, slot?: Slot): Event {
    const insert = this.db.prepare('INSERT INTO events(runId, kind, text, createdAt) VALUES (?, ?, ?, ?)');
    // 仅双人讨论的非用户事件用结构化载荷，发言人由调度器指定，不能根据助手输出猜测。
    const payload = runId.startsWith(discussionPrefix) && kind !== 'user' ? JSON.stringify({slot, text}) : text;
    const { lastInsertRowid } = insert.run(runId, kind, payload, createdAt);
    return { id: Number(lastInsertRowid), sessionId, runId, kind, text, createdAt, ...(slot && {slot}) };
  }

  startRun(sessionId: string, prompt: string, runId: string = randomUUID()): { runId: string; event: Event } {
    return this.transaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw new StoreError(404, '找不到会话。');
      if (session.status === 'running') throw new StoreError(409, '此会话已有执行中的任务。');
      if (!prompt.trim()) throw new StoreError(400, '消息不能为空。');
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO runs(id, sessionId, status, startedAt) VALUES (?, ?, 'running', ?)`).run(runId, sessionId, now);
      this.db.prepare('UPDATE sessions SET latestRunId = ?, updatedAt = ? WHERE id = ?').run(runId, now, sessionId);
      return { runId, event: this.insertEvent(sessionId, runId, 'user', prompt, now) };
    });
  }

  private assertActiveRun(sessionId: string, runId: string): void {
    if (!this.db.prepare("SELECT 1 FROM runs WHERE id = ? AND sessionId = ? AND status = 'running'").get(runId, sessionId)) {
      throw new StoreError(409, '该执行已结束或属于其他会话。');
    }
  }

  appendEvent(sessionId: string, runId: string, kind: EventKind, text: string, slot?: Slot): Event {
    return this.transaction(() => {
      this.assertActiveRun(sessionId, runId);
      const now = new Date().toISOString();
      this.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?').run(now, sessionId);
      return this.insertEvent(sessionId, runId, kind, text, now, slot);
    });
  }

  setNativeSessionId(sessionId: string, runId: string, nativeId: string): void {
    this.transaction(() => {
      this.assertActiveRun(sessionId, runId);
      if (!nativeId.trim()) throw new StoreError(400, '原生会话 ID 不能为空。');
      const current = this.getSession(sessionId)!;
      if (current.nativeSessionId === nativeId) return;
      if (current.nativeSessionId || this.db.prepare('SELECT 1 FROM sessions WHERE nativeSessionId = ?').get(nativeId)) {
        throw new StoreError(409, '原生会话 ID 与已保存的绑定冲突。');
      }
      this.db.prepare('UPDATE sessions SET nativeSessionId = ? WHERE id = ?').run(nativeId, sessionId);
    });
  }

  finishRun(sessionId: string, runId: string, status: FinishStatus, explanation: string): Event | undefined {
    return this.transaction(() => this.completeRun(sessionId, runId, status, explanation));
  }

  private completeRun(sessionId: string, runId: string, status: FinishStatus, explanation: string): Event | undefined {
    // 按执行 ID 和当前状态收尾。晚到的退出通知不能影响用户已经开始的下一轮。
    const now = new Date().toISOString();
    const result = this.db.prepare(`UPDATE runs SET status = ?, finishedAt = ?
      WHERE id = ? AND sessionId = ? AND status = 'running'`).run(status, now, runId, sessionId);
    if (!result.changes) return undefined;
    this.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?').run(now, sessionId);
    return this.insertEvent(sessionId, runId, status === 'failed' || status === 'interrupted' ? 'error' : 'info', explanation, now);
  }
}
