import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, mkdtempDisposable, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'
import { Scheduler } from '../server/scheduler.ts'
import { registerTaskRoutes } from '../server/task-routes.ts'
import { taskKey } from '../server/task-key.ts'
import { createApp } from '../server/app.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import { git, workspacePlan } from '../server/worktrees.ts'
import type { startCodexRun } from '../server/native.ts'
import type { Task } from '../server/task-store.ts'

test('列表按任务读取手动执行的当前进度，执行结束后清除，不覆盖自动协作', async t => {
  const app = Fastify()
  const db = new Store(':memory:')
  t.after(async () => { await app.close(); db.close() })
  const scheduler = new Scheduler(2)
  const project = db.addProject(path.resolve('fixture'))
  const task = db.tasks.create(project.id, '任务', '修改网页', '保留功能', 'a'.repeat(40), 'main')
  const other = db.tasks.create(project.id, '另一项', '修改标题', '保留正文', 'a'.repeat(40), 'main')
  let automatic = false
  registerTaskRoutes(app, db, project.path, () => {}, scheduler, undefined,
    id => automatic && id === task.id ? {stage: 'checking'} : undefined)
  const read = async () => {
    const response = await app.inject('/api/projects/' + project.id + '/tasks')
    assert.equal(response.statusCode, 200, response.body)
    const {tasks} = response.json<{tasks: Array<Task & {manualStage?: string; automatic?: {stage: string}}>}>()
    assert.equal(tasks.find(item => item.id === other.id)?.manualStage, undefined)
    return tasks.find(item => item.id === task.id)!
  }
  for (const kind of ['implement', 'fusion', 'verify', 'result-check', 'improve', 'merge'] as const) {
    const release = scheduler.acquire({taskId: task.id, runId: kind, kind, paths: [], slots: 0})
    assert.equal((await read()).manualStage, kind === 'result-check' ? 'verify' : kind)
    if (kind === 'result-check') assert.equal(scheduler.has(task.id, 'verify'), false)
    automatic = true
    const running = await read()
    assert.equal(running.automatic?.stage, 'checking')
    assert.equal(running.manualStage, undefined)
    release()
    automatic = false
    assert.equal((await read()).manualStage, undefined)
  }
})

test('副本独占操作开始后不能新绑会话，检查期间加锁也会阻止写入', async t => {
  await using root = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'aw-session-'))
  const app = Fastify()
  const db = new Store(':memory:')
  t.after(async () => { await app.close(); db.close() })
  const scheduler = new Scheduler(2)
  const project = db.addProject(path.join(root.path,'project'))
  await mkdir(project.path)
  await git(project.path,['init','--quiet','--template=','--initial-branch=main'])
  await git(project.path,['commit','--allow-empty','--no-gpg-sign','-m','起点'],
    ['-c','user.name=test','-c','user.email=test@localhost'])
  const base = (await git(project.path,['rev-parse','HEAD'])).trim()
  const task = db.tasks.create(project.id,'任务','修改网页','保留功能',base,'main')
  const plans = (['A','B'] as const).map(slot=>({slot,...workspacePlan(path.join(root.path,'worktrees'),task.id,slot)}))
  const [copy] = plans
  await git(project.path,['worktree','add','-b',copy.branch,'--',copy.path,base])
  db.tasks.claim(task.id)
  db.tasks.finish(task.id,plans)
  registerTaskRoutes(app,db,root.path,()=>{},scheduler)
  const bind = () => app.inject({method:'POST',url:'/api/tasks/'+task.id+'/workspaces/A/session'})
  const lock = () => scheduler.acquire({taskId:task.id,runId:randomUUID(),kind:'prepare',slots:0,paths:[project.path,copy.path]})
  let release = lock()
  const get = db.tasks.get.bind(db.tasks)
  // inspect 读取任务后就会等 Git，利用这个确定的异步边界模拟另一标签页开始恢复。
  const read = t.mock.method(db.tasks,'get',(id:string)=>{
    if (!scheduler.has(task.id,'prepare')) queueMicrotask(()=>{ release = lock() })
    return get(id)
  })
  assert.equal((await bind()).statusCode,409)
  assert.equal(read.mock.callCount(),0)
  release()
  assert.equal((await bind()).statusCode,409)
  read.mock.restore()
  assert.equal(scheduler.has(task.id,'prepare'),true)
  assert.equal(db.listSessions().length,0)
  assert.equal(get(task.id)?.workspaces.find(w=>w.slot === 'A')?.sessionId,null)
  release()
  assert.equal((await bind()).statusCode,200)
  assert.equal(db.listSessions().length,1)
})

test('原网页任务编号保持不变，普通任务不跨项目或入口复用编号', () => {
  const requestId = '7b259f16-6982-4542-98c9-cde5b983b807'
  const original = '80e02af8-227c-8046-adf3-ee257ff5aeab'
  assert.equal(taskKey('automatic','sandbox',requestId),original)
  const manual = taskKey('manual','sandbox',requestId)
  assert.notEqual(manual,original)
  assert.notEqual(taskKey('manual','other',requestId),manual)
})

test('普通任务按项目和请求号保存一次，重开服务可查回原记录，不自动准备或执行', {timeout:60_000}, async t => {
  const root = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'aw-request-'))
  const project = path.join(root.path, 'project')
  const dataDir = path.join(root.path, 'data')
  const other = path.join(root.path, 'other')
  await Promise.all([project,other,dataDir].map(item => mkdir(item)))
  const runtime = { name:'fixture', installed:true, version:'test' }
  const agents = nativeAgents({
    runtimes:{codex:runtime,antigravity:runtime},
    startRun:() => assert.fail('查询或重放请求不能使用模型'),
    startWrite:() => assert.fail('查询或重放请求不能使用模型'),
  })
  const open = async () => {
    const db = new Store(path.join(dataDir,'workspace.sqlite'))
    const app = await createApp({store:db, defaultProjectPath:project, dataDir, agents, desktopRoot:path.join(root.path,'work')})
    return {db, app, close:async () => {await app.close(); db.close()}}
  }
  let service = await open()
  t.after(async () => {await service.close(); await root.remove()})
  const get = (url:string) => service.app.inject({method:'GET',url})
  const post = (url:string, payload:Record<string,unknown> = {}) => service.app.inject({method:'POST',url,payload})
  const projectId = service.db.listProjects()[0].id
  const otherId = service.db.addProject(other).id
  const prefix = '/api/projects/' + projectId
  const url = prefix + '/tasks'
  const requestId = randomUUID()
  const lookup = (id = projectId, key:string = requestId) => get('/api/projects/' + id + '/task-requests/' + key)
  const form = {requestId,title:'加筛选',goal:'增加筛选',acceptance:'保留其他功能'}
  assert.equal((await lookup('missing')).statusCode,404)
  assert.equal((await lookup(projectId,'invalid')).statusCode,400)
  assert.deepEqual((await lookup()).json(),{taskId:null})
  assert.deepEqual(await readdir(project),[])
  assert.equal((await post(url,form)).statusCode,400)
  const preparation = prefix + '/preparation'
  const {token} = (await get(preparation)).json()
  const {branch,baseCommit} = (await post(preparation,{confirm:true,token})).json()
  const body = {...form,expectedBase:{branch,baseCommit}}
  for (const invalid of [null,'invalid',true]) {
    assert.equal((await post(url,{...body,requestId:invalid})).statusCode,400)
  }
  assert.deepEqual(service.db.tasks.list(projectId),[])
  const results = await Promise.all([post(url,body),post(url,body)])
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,201])
  const task = results.find(r=>r.statusCode===201)!.json<Task>()
  assert.equal(task.status,'awaiting_approval')
  assert.deepEqual(results.find(r=>r.statusCode===200)!.json(),{...task,replayed:true})
  assert.deepEqual(service.db.tasks.list(projectId),[task])
  assert.deepEqual((await lookup(otherId)).json(),{taskId:null})
  assert.deepEqual((await lookup(projectId,randomUUID())).json(),{taskId:null})
  assert.deepEqual((await lookup()).json(),{taskId:task.id})
  for (const conflict of [{title:'另一个标题'}, {goal:'另一条需求'}, {acceptance:'另一个要求'},
    {expectedBase:{branch:'other',baseCommit}}, {expectedBase:{branch,baseCommit:'0'.repeat(40)}}]) {
    assert.equal((await post(url,{...body,...conflict})).statusCode,409)
  }
  await service.close()
  service = await open()
  assert.deepEqual((await lookup()).json(),{taskId:task.id})
  assert.deepEqual((await post(url,{...body,title:'  加筛选 '})).json(),{...task,replayed:true})
  const taskUrl = '/api/tasks/' + task.id
  assert.equal((await get(taskUrl)).json().status,'awaiting_approval')
  const approved = (await post(taskUrl + '/approve')).json<Task>()
  assert.equal(approved.status,'ready')
  assert.deepEqual((await post(url,body)).json(),{...approved,replayed:true})
  assert.deepEqual(service.db.tasks.list(projectId),[approved])
  const separate = await post(url,{...body,requestId:randomUUID()})
  assert.equal(separate.statusCode,201)
  assert.notEqual(separate.json().id,task.id)
  assert.equal(service.db.tasks.list(projectId).length,2)
})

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
  const preparation = '/api/projects/' + projectId + '/preparation'
  const {branch, baseCommit} = (await get(preparation)).json()
  assert.equal(branch, 'main')
  assert.equal(baseCommit, (await git('rev-parse', 'HEAD')).stdout.trim())
  const expectedBase = {branch, baseCommit}
  for (const malformed of [null, {}, {branch}, {...expectedBase, extra:true}]) {
    assert.equal((await post(tasks, {...form, expectedBase:malformed})).statusCode, 400)
  }
  // 另一窗口切换到同一提交的分支，或在同一分支产生新提交，都要重新核对。
  await git('switch', '-c', 'another')
  assert.equal((await post(tasks, {...form, expectedBase})).statusCode, 409)
  await git('switch', 'main')
  await git('commit', '--allow-empty', '-m', 'next')
  assert.equal((await post(tasks, {...form, expectedBase})).statusCode, 409)
  assert.deepEqual((await get(tasks)).json().tasks, [])
  const refreshed = (await get(preparation)).json()
  const task = (await post(tasks, {...form, expectedBase:{branch, baseCommit:refreshed.baseCommit}})).json<Task>()
  assert.equal(task.baseCommit, refreshed.baseCommit)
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
  // 临时工作树被移走时，不能给它创建会话，也不能影响另一版。放回原位即可重新检查。
  const second = ready.workspaces.find(item => item.slot === 'B')!
  const moved = path.join(root,'moved-B')
  await rename(second.path, moved)
  try {
    const absent = await get(base + '/workspaces/B')
    assert.equal(absent.statusCode,409)
    assert.match(absent.json().error,/不存在或已移动/)
    assert.equal((await post(base + '/workspaces/B/session')).statusCode,409)
    assert.deepEqual((await get(base + '/workspaces/A')).json(), aStatus)
  } finally { await rename(moved,second.path) }
  assert.deepEqual((await get(base + '/workspaces/B')).json().changedFiles,['task.txt'])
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
  const state = (await get('/api/state')).json()
  assert.equal(state.canCheckResult, true)
  assert.equal(state.sessions.filter((s: {workspacePath?: string}) => s.workspacePath).length, 2)
})
