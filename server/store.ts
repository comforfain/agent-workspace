import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore } from './task-store.ts';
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
  createdAt: string;
}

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

  getProject(id: string): Project | undefined {
    return this.db.prepare('SELECT id, name, path FROM projects WHERE id = ?').get(id) as unknown as Project | undefined;
  }

  addProject(canonicalPath: string): Project {
    if (!path.isAbsolute(canonicalPath)) throw new StoreError(400, '项目需要使用绝对路径。');
    const projectPath = path.resolve(canonicalPath);
    const key = process.platform === 'win32' ? projectPath.toLowerCase() : projectPath;
    this.db.prepare(`INSERT INTO projects(id, path, pathKey, name) VALUES (?, ?, ?, ?)
        ON CONFLICT(pathKey) DO NOTHING`).run(randomUUID(), projectPath, key, path.basename(projectPath) || projectPath);
    return this.db.prepare('SELECT id, name, path FROM projects WHERE pathKey = ?').get(key) as unknown as Project;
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
    return this.db.prepare(`SELECT e.id, r.sessionId, e.runId, e.kind, e.text, e.createdAt
      FROM runs r JOIN events e ON e.runId = r.id WHERE r.sessionId = ? ORDER BY e.id`).all(sessionId) as unknown as Event[];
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

  private insertEvent(sessionId: string, runId: string, kind: EventKind, text: string, createdAt: string): Event {
    const insert = this.db.prepare('INSERT INTO events(runId, kind, text, createdAt) VALUES (?, ?, ?, ?)');
    const { lastInsertRowid } = insert.run(runId, kind, text, createdAt);
    return { id: Number(lastInsertRowid), sessionId, runId, kind, text, createdAt };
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

  appendEvent(sessionId: string, runId: string, kind: EventKind, text: string): Event {
    return this.transaction(() => {
      this.assertActiveRun(sessionId, runId);
      const now = new Date().toISOString();
      this.db.prepare('UPDATE sessions SET updatedAt = ? WHERE id = ?').run(now, sessionId);
      return this.insertEvent(sessionId, runId, kind, text, now);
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
