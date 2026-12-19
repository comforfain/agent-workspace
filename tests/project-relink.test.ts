import assert from 'node:assert/strict'
import {mkdir, mkdtempDisposable, readFile, readdir, realpath, writeFile} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import {join, parse} from 'node:path'
import test from 'node:test'
import {relinkProject} from '../server/project-relink.ts'
import {Scheduler} from '../server/scheduler.ts'
import {Store} from '../server/store.ts'
import {desktopPlan, git} from '../server/worktrees.ts'

async function fixture() {
  const folder = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-relink-'))
  const store = new Store(':memory:')
  const scheduler = new Scheduler(2)
  const project = store.addProject(join(folder.path,'原位置'))
  const path = join(folder.path,'新位置')
  const roots = {dataDir:join(folder.path,'data'),desktopRoot:join(folder.path,'desktop')}
  const body = {confirm:true, previousPath:project.path, path}
  const repair = (payload:unknown=body) => relinkProject(store, scheduler, project, payload, roots)
  await mkdir(path)
  return {project, store, scheduler, roots, body, path, repair, async [Symbol.asyncDispose]() {
    store.close()
    await folder[Symbol.asyncDispose]()
  }}
}

test('显式确认同一项目后修复失效路径，原有会话和历史完整保留，旧请求不能重放', async () => {
  await using f = await fixture()
  const {project, store, body, path} = f
  const chat = store.createSession(project.id,'A','讨论')
  const {runId} = store.startRun(chat.id,'如何预览？')
  await assert.rejects(f.repair(), {statusCode:409, message:/会话|执行/})
  store.finishRun(chat.id,runId,'succeeded','完成')
  const sessions = store.listSessions(), events = store.listEvents(chat.id)
  for (const payload of [null, {}, {path}, {...body,confirm:false}, {...body,confirm:1}, {...body,overwrite:true}]) {
    await assert.rejects(f.repair(payload), {statusCode:400})
  }
  await assert.rejects(f.repair({...body,previousPath:path}), {statusCode:409})
  assert.equal(store.getProject(project.id)?.path,project.path)
  const updated = await f.repair()
  assert.deepEqual({...updated}, {id:project.id, path, name:'新位置'})
  assert.equal(store.getProjectByPath(project.path),undefined)
  assert.deepEqual(store.getProjectByPath(path),updated)
  assert.deepEqual(store.listSessions(),sessions)
  assert.deepEqual(store.listEvents(chat.id),events)
  assert.deepEqual(await readdir(path),[])
  await assert.rejects(f.repair(), {statusCode:409})
  assert.equal(f.scheduler.busy,false)
})

test('原项目尚在、被文件占用或目标已登记时拒绝修复，避免覆盖其它项目', async () => {
  for (const type of ['existing','file','registered']) {
    await using f = await fixture()
    if (type === 'existing') await mkdir(f.project.path)
    if (type === 'file') await writeFile(f.project.path, '保留原文')
    if (type === 'registered') f.store.addProject(f.path)
    const previous = f.store.listProjects()
    await assert.rejects(f.repair(),{statusCode:409})
    assert.deepEqual(f.store.listProjects(),previous)
    if (type === 'file') assert.equal(await readFile(f.project.path,'utf8'),'保留原文')
    assert.equal(f.scheduler.busy,false)
  }
})

test('拒绝无效目标、Git 内部目录和任务副本，原目录和新目录均需避开正在运行的操作', async () => {
  await using f = await fixture()
  const marker = join(f.path,'.git')
  await writeFile(marker,'gitdir: 临时地址')
  const sub = join(f.path,'子目录')
  await mkdir(sub)
  for (const path of ['相对地址',parse(f.path).root,homedir(),marker,sub,f.path,join(sub,'没有的目录')]) {
    await assert.rejects(f.repair({...f.body,path}), (err:unknown) =>
      err instanceof Error && 'statusCode' in err && (err.statusCode === 400 || err.statusCode === 409))
  }
  for (const locked of [f.project.path,f.path]) {
    const release = f.scheduler.acquire({taskId:'busy',runId:'current',kind:'prepare',paths:[locked],slots:0})
    await assert.rejects(f.repair(),{statusCode:409,message:/正在使用/})
    release()
  }
  assert.deepEqual(f.store.getProject(f.project.id),f.project)
  assert.equal(f.scheduler.busy,false)
})

test('检查与写入之间新开会话、启动会话或新建任务都要重新核对', async () => {
  await using f = await fixture()
  const {store, project, path} = f
  const before = store.projectBindings(project.id)
  const session = store.createSession(project.id,'A','刚建立的讨论')
  const stale = {statusCode:409,message:/已变化/}
  assert.throws(()=>store.relinkProject(project,path,before), stale)
  const idle = store.projectBindings(project.id)
  const {runId} = store.startRun(session.id,'开始检查')
  assert.throws(()=>store.relinkProject(project,path,idle), stale)
  store.finishRun(session.id,runId,'succeeded','结束')
  store.tasks.create(project.id,'刚建立的任务','需求','检查','a'.repeat(40))
  assert.throws(()=>store.relinkProject(project,path,idle), stale)
  assert.deepEqual(store.getProject(project.id),project)
  assert.equal(store.getProjectByPath(path),undefined)
})

test('两次同时修复只有一个位置生效，另一请求不能覆盖已修复的项目', async () => {
  await using f = await fixture()
  const other = join(f.path,'另一项目')
  await mkdir(other)
  const targets = [f.path,other]
  const results = await Promise.allSettled(targets.map(path=>f.repair({...f.body,path})))
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const index = results.findIndex(r=>r.status==='fulfilled')
  assert.equal(f.store.getProject(f.project.id)?.path,targets[index])
  assert.equal(f.store.getProjectByPath(targets[1-index]),undefined)
  assert.equal(f.scheduler.busy,false)
})

test('修复前核对每个任务的基准提交，缺失时保留原记录', async () => {
  await using f = await fixture()
  const task = f.store.tasks.create(f.project.id,'一个任务','需求','检查','a'.repeat(40))
  await assert.rejects(f.repair(),{statusCode:409,message:/Git|版本/})
  const head = await init(f.path)
  f.store.tasks.create(f.project.id,'另一个任务','需求','检查',head)
  await assert.rejects(f.repair(),{statusCode:409,message:/版本|提交/})
  assert.deepEqual(f.store.tasks.get(task.id),task)
  assert.deepEqual(f.store.getProject(f.project.id),f.project)
})

async function init(path:string) {
  await git(path,['init','--quiet','--template=','--initial-branch=main'])
  await git(path,['commit','--allow-empty','--no-gpg-sign','-m','起点'],['-c','user.name=test','-c','user.email=test@localhost'])
  return (await git(path,['rev-parse','HEAD'])).trim()
}

test('有副本时先核对所有 Git 登记，缺副本或有在途任务时不改登记，恢复后可修复', {timeout:60_000}, async () => {
  await using f = await fixture()
  const {store,project,path,roots,scheduler} = f
  const base = await init(path)
  const task = store.tasks.create(project.id,'保留原任务','需求','检查',base)
  store.tasks.claim(task.id)
  await assert.rejects(f.repair(), {statusCode:409,message:/准备|执行/})
  const plans = (['A','B'] as const).map(slot=>({slot,...desktopPlan(roots.desktopRoot,task.id,path,slot)}))
  const old = store.tasks.finish(task.id,plans)
  const add = (plan:typeof plans[number]) => git(path,['worktree','add','-b',plan.branch,'--',plan.path,base])
  await add(plans[0])
  await assert.rejects(f.repair(), {statusCode:409,message:/副本/})
  assert.deepEqual(store.getProject(project.id),project)
  await add(plans[1])
  const release = scheduler.acquire({taskId:task.id,runId:'active',kind:'review',paths:[],slots:1})
  await assert.rejects(f.repair(), {statusCode:409,message:/执行/})
  release()
  const updated = await f.repair()
  assert.equal(updated.id,project.id)
  assert.equal(updated.path,path)
  assert.deepEqual(store.tasks.get(task.id),old)
  assert.equal(scheduler.busy,false)
})
