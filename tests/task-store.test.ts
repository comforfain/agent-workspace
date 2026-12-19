import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Store } from '../server/store.ts'
import { TaskStore } from '../server/task-store.ts'

const commit = 'f'.repeat(40)
function setup(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-workspace-task-'))
  const filename = path.join(root, 'test.sqlite')
  const projects = new Store(filename)
  const project = projects.addProject(root)
  const connections: DatabaseSync[] = []
  function open() {
    const db = new DatabaseSync(filename)
    connections.push(db)
    return { db, store: new TaskStore(db) }
  }
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close()
    projects.close()
    rmSync(root, { recursive: true, force: true })
  })
  function plans(id: string) {
    return (['A', 'B'] as const).map(slot => ({slot, path: path.join(root, id, slot), branch: id + '-' + slot}))
  }
  return { root, project, projects, plans, open, ...open() }
}

test('任务、目标分支和请求回执同事务保存，跨连接重复请求或外层回滚不会留下多余任务', t => {
  const {store, db, project, open} = setup(t)
  const peer = open().store
  const request = {key:crypto.randomUUID(), inputHash:'a'.repeat(64), sourceHash:'b'.repeat(64)}
  const create = (tasks:TaskStore, id:string, key=request.key) =>
    tasks.create(project.id,'接着改','反馈','验收',commit,'main',id,{...request,key})
  assert.equal(peer.request(request.key),undefined)
  const first = create(store,crypto.randomUUID())
  const receipt = {taskId:first.id,inputHash:request.inputHash,sourceHash:request.sourceHash}
  assert.deepEqual(peer.request(request.key),receipt)
  const duplicate = crypto.randomUUID()
  assert.throws(() => create(peer,duplicate),{statusCode:409})
  assert.equal(store.get(duplicate),undefined)
  const target = (id:string) => db.prepare('SELECT branch FROM task_targets WHERE taskId=?').get(id)?.branch
  assert.equal(target(duplicate),undefined)
  assert.equal(target(first.id),'main')
  const key = crypto.randomUUID()
  db.exec('BEGIN IMMEDIATE')
  const rolledBack = create(store,crypto.randomUUID(),key)
  assert.equal(store.request(key)?.taskId,rolledBack.id)
  assert.equal(peer.request(key),undefined)
  db.exec('ROLLBACK')
  assert.equal(store.request(key),undefined)
  assert.equal(target(rolledBack.id),undefined)
  assert.deepEqual(open().store.request(request.key),receipt)
  assert.deepEqual(store.list(project.id),[first])
})

test('审批和工作区登记具有排他性，部分失败可重试', t => {
  const { project, store, plans, open } = setup(t)
  const peer = open().store
  const first = store.create(project.id, '第一个任务', '调整布局', '测试通过', commit)
  const second = store.create(project.id, '第二个任务', '调整布局', '测试通过', commit)
  assert.equal(first.status, 'awaiting_approval')
  assert.equal(store.get('missing'), undefined)
  assert.ok(store.claim(first.id).approvedAt)
  assert.throws(() => peer.claim(first.id), { statusCode: 409 })
  const slots = plans(first.id)
  assert.throws(() => store.finish(first.id, [slots[0], {...slots[1], path: slots[0].path}]), { statusCode: 409 })
  assert.deepEqual(store.get(first.id)!.workspaces, [])
  assert.equal(store.block(first.id, '目录冲突').error, '目录冲突')
  assert.equal(peer.claim(first.id).error, null)
  assert.equal(store.finish(first.id, slots).workspaces.length, 2)
  assert.throws(() => peer.claim(first.id), { statusCode: 409 })
  store.claim(second.id)
  assert.throws(() => store.finish(second.id, slots), { statusCode: 409 })
  assert.equal(store.finish(second.id, plans(second.id)).status, 'ready')
  assert.deepEqual(store.list(project.id).map(task => task.id).sort(), [first.id, second.id].sort())
})

test('重启仅标记准备中的任务，其它状态与会话绑定可复原', t => {
  const { store, db, open, project, plans, projects } = setup(t)
  const create = (title: string) => store.create(project.id, title, '目标', '验收', commit)
  const waiting = create('等待')
  const preparing = create('准备中')
  const complete = create('已就绪')
  store.claim(preparing.id)
  store.claim(complete.id)
  store.finish(complete.id, plans(complete.id))
  const wrongSlot = projects.createSession(project.id, 'B', '错误槽位')
  const a = projects.createSession(project.id, 'A', 'A')
  assert.throws(() => store.bindSession(complete.id, 'A', wrongSlot.id), { statusCode: 409 })
  db.exec('BEGIN IMMEDIATE')
  store.bindSession(complete.id, 'A', a.id)
  db.exec('ROLLBACK')
  assert.equal(store.findWorkspaceBySession(a.id), undefined)
  store.bindSession(complete.id, 'A', a.id)
  store.bindSession(complete.id, 'A', a.id)
  assert.equal(store.sessionPaths().get(a.id), plans(complete.id)[0].path)
  db.close()
  const restored = open().store
  assert.equal(restored.get(waiting.id)?.status, 'awaiting_approval')
  assert.equal(restored.get(preparing.id)?.status, 'interrupted')
  assert.equal(restored.findWorkspaceBySession(a.id)?.task.status, 'ready')
  assert.equal(restored.findWorkspaceBySession(a.id)?.workspace.slot, 'A')
  restored.claim(preparing.id)
  restored.finish(preparing.id, plans(preparing.id))
  assert.throws(() => restored.bindSession(preparing.id, 'A', a.id), { statusCode: 409 })
})

test('同任务交接按预期版本写入，不同任务的首版文件独立', t => {
  const { store, open, root, project, plans } = setup(t)
  const peer = open().store
  function newTask(title: string) {
    const task = store.create(project.id, title, '保留已有布局', '本地测试通过', commit)
    assert.throws(() => store.saveHandoff(task.id, 'A', '提前交接', 0, root), {statusCode: 409})
    store.claim(task.id)
    return store.finish(task.id, plans(task.id))
  }
  const first = newTask('第一次')
  const other = newTask('独立任务')
  const one = store.saveHandoff(first.id, 'A', '只调整按钮', 0, root)
  const initial = readFileSync(one.markdownPath, 'utf8')
  assert.match(initial, /只调整按钮/)
  const record = JSON.parse(readFileSync(one.jsonPath, 'utf8'))
  assert.equal(record.baseCommit, commit)
  assert.equal(record.requirementRevision, 1)
  assert.deepEqual(record.workspaces.map((w: { slot: string }) => w.slot), ['A'])
  assert.throws(() => peer.saveHandoff(first.id, 'B', '旧版本', 0, root), { statusCode: 409 })
  const two = peer.saveHandoff(first.id, 'both', '补充边界', 1, root)
  assert.equal(two.revision, 2)
  assert.equal(readFileSync(one.markdownPath, 'utf8'), initial)
  const independent = store.saveHandoff(other.id, 'B', '另一个任务', 0, root)
  assert.equal(independent.revision, 1)
  assert.notEqual(independent.markdownPath, one.markdownPath)
  assert.deepEqual(store.get(first.id)!.handoffs, [one, two])
})

test('落盘后索引写入失败时，重试保留原文件并产生独立版本目录', t => {
  const { store, db, root, project, plans } = setup(t)
  const task = store.create(project.id, '失败恢复', '目标', '验收', commit)
  store.claim(task.id)
  store.finish(task.id, plans(task.id))
  db.exec("CREATE TRIGGER simulated_failure BEFORE INSERT ON task_handoffs BEGIN SELECT RAISE(ABORT, 'simulated failure'); END")
  assert.throws(() => store.saveHandoff(task.id, 'A', '旧文件', 0, root), /simulated failure/)
  db.exec('DROP TRIGGER simulated_failure')
  assert.deepEqual(store.get(task.id)!.handoffs, [])
  const retained = store.saveHandoff(task.id, 'A', '正式版本', 0, root)
  assert.equal(retained.revision, 1)
  const parent = path.dirname(path.dirname(retained.jsonPath))
  const records = readdirSync(parent).map(dir => JSON.parse(readFileSync(path.join(parent, dir, 'handoff.json'), 'utf8')))
  assert.deepEqual(records.map(record => record.text).sort(), ['旧文件', '正式版本'].sort())
})
