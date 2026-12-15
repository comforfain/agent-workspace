import assert from 'node:assert/strict'
import {mkdir, mkdtempDisposable, readdir, realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import type {Task} from '../server/task-store.ts'
import {git} from '../server/worktrees.ts'
import type {ProjectPreparation} from '../shared/project-preparation.ts'

test('空目录先预览、明确确认后建立本地起点，原项目可创建任务，确认不能跨项目或重放', {timeout: 60_000}, async t => {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-prepare-api-'))
  const project = join(temp.path, '新建项目')
  const other = join(temp.path, '其他项目')
  const dataDir = join(temp.path, 'data')
  const store = new Store(':memory:')
  let app: Awaited<ReturnType<typeof createApp>>
  t.after(async () => {
    await app?.close()
    store.close()
    await temp.remove()
  })
  await Promise.all([project, other, dataDir].map(dir => mkdir(dir)))
  const runtime = {name: 'fixture', installed: false, version: null}
  const deny = () => assert.fail('项目准备与创建任务记录不能调用模型')
  const agents = nativeAgents({runtimes: {codex: runtime, antigravity: runtime}, startRun: deny, startWrite: deny})
  app = await createApp({store, agents, dataDir, defaultProjectPath: project})
  const {id} = store.listProjects()[0]
  const second = store.addProject(other)
  const base = '/api/projects/' + id
  const url = base + '/preparation'
  const check = await app.inject(url)
  assert.equal(check.statusCode, 200, check.body)
  const plan = check.json<ProjectPreparation>()
  assert.equal(plan.kind, 'empty', check.body)
  assert.deepEqual(plan.files, [])
  assert.ok(plan.token)
  assert.deepEqual(await readdir(project), [])

  const approval = {confirm: true, token: plan.token}
  for (const payload of [{token: plan.token}, {confirm: false, token: plan.token}, {confirm: true}, {...approval, path: other}]) {
    const denied = await app.inject({method: 'POST', url, payload})
    assert.equal(denied.statusCode, 400, denied.body)
  }
  const wrongProject = await app.inject({method: 'POST', url: '/api/projects/' + second.id + '/preparation', payload: approval})
  assert.equal(wrongProject.statusCode, 409, wrongProject.body)
  assert.deepEqual(await readdir(project), [])
  assert.deepEqual(await readdir(other), [])

  const saved = await app.inject({method: 'POST', url, payload: approval})
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json<ProjectPreparation>().kind, 'ready')
  assert.deepEqual(await readdir(project), ['.git'])
  const head = (await git(project, ['rev-parse', '--verify', 'HEAD'])).trim()
  const replay = await app.inject({method: 'POST', url, payload: approval})
  assert.equal(replay.statusCode, 409, replay.body)
  assert.equal((await git(project, ['rev-list', '--count', 'HEAD'])).trim(), '1')
  const current = (await app.inject(url)).json<ProjectPreparation>()
  assert.equal(current.kind, 'ready')
  assert.equal(current.token, undefined)

  const payload = {title: '新项目', goal: '开发一个任务管理页', acceptance: '可以按状态筛选'}
  const created = await app.inject({method: 'POST', url: base + '/tasks', payload})
  assert.equal(created.statusCode, 201, created.body)
  const task = created.json<Task>()
  assert.equal(task.projectId, id)
  assert.equal(task.goal, payload.goal)
  assert.equal(task.baseCommit, head)
  assert.equal(task.status, 'awaiting_approval')
  assert.deepEqual(task.workspaces, [])
  assert.deepEqual(store.listSessions(), [])
  assert.equal((await git(project, ['worktree', 'list', '--porcelain'])).match(/^worktree /gm)?.length, 1)
})
