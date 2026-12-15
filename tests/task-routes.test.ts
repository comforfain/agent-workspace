import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createApp } from '../server/app.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import type { startCodexRun } from '../server/native.ts'
import type { Task } from '../server/task-store.ts'

test('从人工批准到工作区、定向交接和只读会话', { timeout: 60000 }, async t => {
  const tempRoot = await realpath(tmpdir())
  const root = await mkdtemp(path.join(tempRoot, 'workbench-api-task-'))
  const project = path.join(root, 'project')
  const dataDir = path.join(root, 'data')
  await mkdir(project)
  const db = new Store(path.join(dataDir, 'workspace.sqlite'))
  const runtime = { name: 'offline test', installed: true, version: 'test' }
  const calls: Array<Parameters<typeof startCodexRun>[0]> = []
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime },
    startRun(input) {
      calls.push(input)
      return { done: Promise.resolve({ ok: true, cancelled: false }), cancel() {} }
    }
  })
  const app = await createApp({ store: db, defaultProjectPath: project, dataDir, agents })
  t.after(async () => {
    await app.close()
    db.close()
    if (path.dirname(root) === tempRoot && path.basename(root).startsWith('workbench-api-task-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const get = (url: string) => app.inject({ method: 'GET', url })
  const post = (url: string, payload: Record<string, unknown> = {}) => app.inject({ method: 'POST', url, payload })
  const projectId = db.listProjects()[0].id
  const tasks = '/api/projects/' + projectId + '/tasks'
  const form = { title: '并行比较', goal: '检查任务列表', acceptance: '保留原有新增功能' }
  assert.equal((await post(tasks, form)).statusCode, 409)
  const git = (...args: string[]) => promisify(execFile)('git', [
    '-c', 'user.name=Workspace QA', '-c', 'user.email=fixture@localhost',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args
  ], { cwd: project, windowsHide: true })
  await git('init', '-b', 'main')
  await writeFile(path.join(project, 'task.txt'), 'baseline\n')
  await git('add', '--', 'task.txt')
  await git('commit', '-m', 'baseline')
  const task = (await post(tasks, form)).json<Task>()
  const base = '/api/tasks/' + task.id
  assert.equal(task.status, 'awaiting_approval')
  assert.deepEqual(task.workspaces, [])
  assert.equal((await post(base + '/workspaces/A/session')).statusCode, 409)
  const approvals = await Promise.all([post(base + '/approve'), post(base + '/approve')])
  assert.ok(approvals.some(r => r.statusCode === 200))
  const ready = (await get(base)).json<Task>()
  assert.equal(ready.status, 'ready')
  assert.equal(ready.workspaces.length, 2)
  assert.deepEqual((await post(base + '/approve')).json().workspaces, ready.workspaces)
  for (const w of ready.workspaces) await writeFile(path.join(w.path, 'task.txt'), w.slot + '\n')
  assert.equal(await readFile(path.join(project, 'task.txt'), 'utf8'), 'baseline\n')
  const aStatus = (await get(base + '/workspaces/A')).json()
  assert.equal(aStatus.head, task.baseCommit)
  assert.deepEqual(aStatus.changedFiles, ['task.txt'])
  const common = { target: 'both', text: '共同验收约定', expectedRevision: 0 }
  assert.equal((await post(base + '/handoffs', common)).statusCode, 200)
  assert.equal((await post(base + '/handoffs', common)).statusCode, 409)
  const update = await post(base + '/handoffs', { target: 'B', text: 'B 专属说明', expectedRevision: 1 })
  const record = JSON.parse(await readFile(update.json<Task>().handoffs[1].jsonPath, 'utf8'))
  assert.equal(record.baseCommit, task.baseCommit)
  assert.equal(record.target, 'B')
  for (const w of ready.workspaces) {
    const route = base + '/workspaces/' + w.slot + '/session'
    const session = (await post(route)).json()
    assert.equal((await post(route)).json().id, session.id)
    assert.equal((await get('/api/sessions/' + session.id)).json().session.workspacePath, w.path)
    const messages = '/api/sessions/' + session.id + '/messages'
    const previous = calls.length
    assert.equal((await post(messages, { text: '禁止发送交接', agentId: 'antigravity' })).statusCode, 409)
    assert.equal(calls.length, previous)
    assert.equal((await post(messages, { text: '请审阅' })).statusCode, 202)
    const call = calls.at(-1)!
    assert.equal(call.cwd, w.path)
    assert.equal(call.nativeSessionId, null)
    assert.match(call.prompt, /请审阅/)
    assert.ok(call.prompt.includes(w.slot === 'A' ? '共同验收约定' : 'B 专属说明'))
    if (w.slot === 'A') assert.ok(!call.prompt.includes('B 专属说明'))
    assert.equal((await get('/api/sessions/' + session.id)).json().events[0].text, '请审阅')
  }
  assert.equal((await get(tasks)).json().tasks.length, 1)
  assert.equal((await get('/api/state')).json().sessions.filter((s: {workspacePath?: string}) => s.workspacePath).length, 2)
})
