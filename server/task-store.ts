import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { StoreError, type Slot } from './store.ts'

export type TaskStatus = 'awaiting_approval' | 'preparing' | 'ready' | 'blocked' | 'interrupted'
export type HandoffTarget = Slot | 'both'
export interface TaskWorkspace {
  slot: Slot
  path: string
  branch: string
  sessionId: string | null
}
export interface Handoff {
  revision: number
  target: HandoffTarget
  text: string
  createdAt: string
  markdownPath: string
  jsonPath: string
}
export interface Task {
  id: string
  projectId: string
  title: string
  goal: string
  acceptance: string
  baseCommit: string
  status: TaskStatus
  error: string | null
  createdAt: string
  approvedAt: string | null
  workspaces: TaskWorkspace[]
  handoffs: Handoff[]
}
type TaskRow = Omit<Task, 'workspaces' | 'handoffs'>
type WorkspacePlan = Omit<TaskWorkspace, 'sessionId'>
export type TaskRequest = {key: string; inputHash: string; sourceHash: string}

function handoffDirectory(root: string, task: TaskRow, revision: number) {
  if (!path.isAbsolute(root)) throw new StoreError(400, '交接目录必须为绝对路径。')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  let parent = realpathSync(root)
  for (const name of ['projects', task.projectId, 'tasks', task.id, 'handoffs']) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new StoreError(409, '任务目录标识无效。')
    parent = path.join(parent, name)
    try { mkdirSync(parent, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!lstatSync(parent).isDirectory()) throw new StoreError(409, '交接路径存在非受管目录或链接。')
  }
  // 崩溃可能留下已写入而尚未登记的目录。独占新目录，不覆盖此前的任何产物。
  const directory = path.join(parent, String(revision).padStart(4, '0') + '-' + randomUUID())
  mkdirSync(directory, { mode: 0o700 })
  return directory
}

export class TaskStore {
  private db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.db.exec('PRAGMA foreign_keys = ON')
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id),
          title TEXT NOT NULL, goal TEXT NOT NULL, acceptance TEXT NOT NULL, baseCommit TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('awaiting_approval','preparing','ready','blocked','interrupted')),
          error TEXT, createdAt TEXT NOT NULL, approvedAt TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS tasks_per_project ON tasks(projectId);
        CREATE TABLE IF NOT EXISTS task_requests (
          requestKey TEXT PRIMARY KEY, taskId TEXT NOT NULL UNIQUE REFERENCES tasks(id),
          inputHash TEXT NOT NULL CHECK(length(inputHash)=64),
          sourceHash TEXT NOT NULL CHECK(length(sourceHash)=64)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS task_workspaces (
          taskId TEXT NOT NULL REFERENCES tasks(id), slot TEXT NOT NULL CHECK (slot IN ('A','B')),
          path TEXT NOT NULL, pathKey TEXT NOT NULL UNIQUE, branch TEXT NOT NULL,
          sessionId TEXT UNIQUE REFERENCES sessions(id),
          PRIMARY KEY(taskId,slot), UNIQUE(taskId,branch)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS task_handoffs (
          taskId TEXT NOT NULL REFERENCES tasks(id), revision INTEGER NOT NULL CHECK(revision > 0),
          target TEXT NOT NULL CHECK (target IN ('A','B','both')), text TEXT NOT NULL, createdAt TEXT NOT NULL,
          markdownPath TEXT NOT NULL, jsonPath TEXT NOT NULL, PRIMARY KEY(taskId,revision)
        ) STRICT;
      `)
      // 外层工作台实例锁保证只有当前进程负责恢复，不自动重复执行 Git 操作。
      this.db.prepare("UPDATE tasks SET status='interrupted', error=? WHERE status='preparing'")
        .run('服务已重启，请检查工作区后重新准备。')
    })
  }

  private transaction<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT task_store_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE task_store_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO task_store_write; RELEASE task_store_write' : 'ROLLBACK')
      throw error
    }
  }

  private taskRow(id: string): TaskRow {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id)
    if (!row) throw new StoreError(404, '找不到任务。')
    return row as unknown as TaskRow
  }

  private readTasks(by: 'id' | 'projectId', value: string): Task[] {
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE ${by}=? ORDER BY createdAt DESC, rowid DESC`).all(value)
    const tasks = new Map<string, Task>()
    for (const row of rows as unknown as TaskRow[]) tasks.set(row.id, { ...row, workspaces: [], handoffs: [] })
    if (!tasks.size) return []
    const workspaces = this.db.prepare(`
      SELECT w.taskId, w.slot, w.path, w.branch, w.sessionId FROM task_workspaces w
      JOIN tasks t ON t.id=w.taskId WHERE t.${by}=? ORDER BY w.taskId, w.slot`).all(value)
    for (const { taskId, ...workspace } of workspaces as unknown as (TaskWorkspace & {taskId: string})[]) {
      tasks.get(taskId)!.workspaces.push(workspace)
    }
    const handoffs = this.db.prepare(`SELECT h.* FROM task_handoffs h
      JOIN tasks t ON t.id=h.taskId WHERE t.${by}=? ORDER BY h.taskId, h.revision`).all(value)
    for (const { taskId, ...handoff } of handoffs as unknown as (Handoff & {taskId: string})[]) {
      tasks.get(taskId)!.handoffs.push(handoff)
    }
    return [...tasks.values()]
  }

  get(id: string): Task | undefined { return this.readTasks('id', id)[0] }
  list(projectId: string): Task[] { return this.readTasks('projectId', projectId) }

  request(key: string) {
    const row = this.db.prepare('SELECT taskId,inputHash,sourceHash FROM task_requests WHERE requestKey=?').get(key)
    if (row) return {taskId:String(row.taskId), inputHash:String(row.inputHash), sourceHash:String(row.sourceHash)}
  }

  create(projectId: string, title: string, goal: string, acceptance: string, baseCommit: string, targetBranch?: string,
    id: string = randomUUID(), request?: TaskRequest): Task {
    if (!this.db.prepare('SELECT id FROM projects WHERE id=?').get(projectId)) throw new StoreError(404, '找不到项目。')
    if (!title.trim() || !goal.trim() || !acceptance.trim()) throw new StoreError(400, '请填写标题、任务目标与验收标准。')
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)) throw new StoreError(400, '任务需要完整的基准提交。')
    this.transaction(() => {
      this.db.prepare(`INSERT INTO tasks(id,projectId,title,goal,acceptance,baseCommit,status,createdAt)
        VALUES(?,?,?,?,?,?,'awaiting_approval',?)`).run(id, projectId, title.trim(), goal.trim(), acceptance.trim(), baseCommit, new Date().toISOString())
      if (targetBranch) this.db.prepare('INSERT INTO task_targets(taskId,branch,head) VALUES (?,?,?)').run(id, targetBranch, baseCommit)
      if (request) {
        // 与任务一起提交。相同编号已占用时，整笔事务回滚，包括刚登记的分支。
        const saved = this.db.prepare(`INSERT INTO task_requests(requestKey,taskId,inputHash,sourceHash)
          VALUES(?,?,?,?) ON CONFLICT(requestKey) DO NOTHING`).run(request.key,id,request.inputHash,request.sourceHash)
        if (!saved.changes) throw new StoreError(409, '该请求已受理，请重新核对已保存的任务。')
      }
    })
    return this.get(id)!
  }

  claim(id: string): Task {
    this.taskRow(id)
    const result = this.db.prepare(`UPDATE tasks SET status='preparing', approvedAt=?, error=NULL
      WHERE id=? AND status IN ('awaiting_approval','blocked','interrupted')`).run(new Date().toISOString(), id)
    if (!result.changes) throw new StoreError(409, '任务已在准备或工作区已就绪。')
    return this.get(id)!
  }

  finish(id: string, slots: WorkspacePlan[]): Task {
    this.transaction(() => {
      if (this.taskRow(id).status !== 'preparing') throw new StoreError(409, '任务未进入工作区准备阶段。')
      if (slots.length !== 2 || !slots.some(w => w.slot === 'A') || !slots.some(w => w.slot === 'B') ||
          slots[0].branch === slots[1].branch) throw new StoreError(400, '必须提供两个独立槽位与分支。')
      for (const workspace of slots) {
        if (!path.isAbsolute(workspace.path) || !workspace.branch.trim()) throw new StoreError(400, '工作区路径或分支无效。')
        const location = path.resolve(workspace.path)
        const pathKey = process.platform === 'win32' ? location.toLowerCase() : location
        if (this.db.prepare('SELECT 1 FROM task_workspaces WHERE pathKey=?').get(pathKey)) {
          throw new StoreError(409, '工作区路径已被其他任务或槽位占用。')
        }
        this.db.prepare(`INSERT INTO task_workspaces(taskId,slot,path,pathKey,branch)
          VALUES(?,?,?,?,?)`).run(id, workspace.slot, location, pathKey, workspace.branch)
      }
      this.db.prepare("UPDATE tasks SET status='ready',error=NULL WHERE id=?").run(id)
    })
    return this.get(id)!
  }

  block(id: string, reason: string): Task {
    this.taskRow(id)
    const result = this.db.prepare("UPDATE tasks SET status='blocked',error=? WHERE id=? AND status='preparing'").run(reason, id)
    if (!result.changes) throw new StoreError(409, '当前任务没有正在准备的工作区。')
    return this.get(id)!
  }

  bindSession(taskId: string, slot: Slot, sessionId: string): void {
    this.transaction(() => {
      const task = this.taskRow(taskId)
      if (task.status !== 'ready') throw new StoreError(409, '任务工作区尚未就绪。')
      const workspace = this.db.prepare('SELECT sessionId FROM task_workspaces WHERE taskId=? AND slot=?').get(taskId, slot)
      if (!workspace) throw new StoreError(404, '找不到任务工作区。')
      if (workspace.sessionId === sessionId) return
      const session = this.db.prepare('SELECT projectId,slot,latestRunId,nativeSessionId FROM sessions WHERE id=?').get(sessionId)
      if (!session) throw new StoreError(404, '找不到会话。')
      if (workspace.sessionId || session.projectId !== task.projectId || session.slot !== slot || session.latestRunId || session.nativeSessionId ||
          this.db.prepare('SELECT 1 FROM task_workspaces WHERE sessionId=?').get(sessionId)) {
        throw new StoreError(409, '工作区需要绑定本项目对应槽位的独立新会话。')
      }
      this.db.prepare('UPDATE task_workspaces SET sessionId=? WHERE taskId=? AND slot=?').run(sessionId, taskId, slot)
    })
  }

  sessionPaths(): Map<string, string> {
    const rows = this.db.prepare('SELECT sessionId,path FROM task_workspaces WHERE sessionId IS NOT NULL').all()
    return new Map(rows.map(row => [String(row.sessionId), String(row.path)]))
  }

  findWorkspaceBySession(sessionId: string): { task: Task; workspace: TaskWorkspace } | undefined {
    const row = this.db.prepare('SELECT taskId FROM task_workspaces WHERE sessionId=?').get(sessionId)
    if (!row) return undefined
    const task = this.get(String(row.taskId))!
    return { task, workspace: task.workspaces.find(w => w.sessionId === sessionId)! }
  }

  saveHandoff(taskId: string, target: HandoffTarget, text: string, expectedRevision: number, artifactRoot: string): Handoff {
    if (!['A', 'B', 'both'].includes(target) || !text.trim() || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new StoreError(400, '交接对象、正文或预期版本无效。')
    }
    return this.transaction(() => {
      const task = this.taskRow(taskId)
      if (task.status !== 'ready') throw new StoreError(409, '请先准备任务工作区。')
      const latest = this.db.prepare('SELECT COALESCE(MAX(revision),0) AS revision FROM task_handoffs WHERE taskId=?').get(taskId)!
      if (latest.revision !== expectedRevision) throw new StoreError(409, '交接版本已变化，请刷新后重新提交。')
      const revision = expectedRevision + 1
      const createdAt = new Date().toISOString()
      const dir = handoffDirectory(artifactRoot, task, revision)
      const markdownPath = path.join(dir, 'handoff.md')
      const jsonPath = path.join(dir, 'handoff.json')
      const workspaces = this.db.prepare('SELECT slot,path,branch FROM task_workspaces WHERE taskId=? ORDER BY slot').all(taskId)
        .filter(w => target === 'both' || w.slot === target)
      const record = { taskId, projectId: task.projectId, revision, source: 'user', target, phase: task.status,
        requirementRevision: 1, baseCommit: task.baseCommit, goal: task.goal, acceptance: task.acceptance, workspaces, text, createdAt }
      const markdown = [
        `# ${task.title}`, '', `任务 ID：${taskId}`, `交接版本：${revision}`, `来源：用户　接收方：${target}`,
        `需求版本：1　当前阶段：${task.status}`, `基准提交：${task.baseCommit}`, '',
        '## 任务目标', '', task.goal, '', '## 验收标准', '', task.acceptance, '', '## 工作区', '',
        ...workspaces.map(w => `- ${w.slot} · ${w.branch} · ${w.path}`), '', '## 交接说明', '', text, '',
      ].join('\n')
      // 两份文件均落盘后才让 SQLite 版本对下游可见，失败回滚时不重用目录。
      writeFileSync(jsonPath, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
      writeFileSync(markdownPath, markdown, { flag: 'wx', mode: 0o600, flush: true })
      this.db.prepare(`INSERT INTO task_handoffs(taskId,revision,target,text,createdAt,markdownPath,jsonPath)
        VALUES(?,?,?,?,?,?,?)`).run(taskId, revision, target, text, createdAt, markdownPath, jsonPath)
      return { revision, target, text, createdAt, markdownPath, jsonPath }
    })
  }
}
