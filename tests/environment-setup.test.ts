import assert from 'node:assert/strict'
import {mkdir,mkdtempDisposable,readdir,realpath,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createApp} from '../server/app.ts'
import {environmentSetup} from '../server/environment-setup.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import type {TrialImageStatus} from '../server/project-trial-docker.ts'
import type {ProjectPreparation} from '../shared/project-preparation.ts'

async function sample(root:string, id:string) {
  const path = join(root,id)
  await mkdir(join(path,'dns_rule_engine'),{recursive:true})
  await writeFile(join(path,'dns_rule_engine','web.py'),'# placeholder')
  await writeFile(join(path,'dns_rule_engine','web_ui.html'),'<main>demo</main>')
  return {id,path}
}
const confirm = (plan:ProjectPreparation) => {
  const offer = plan.profile?.environment?.setup
  assert.equal(offer?.kind,'start-docker')
  assert.match(offer!.token,/^[a-f0-9]{64}$/)
  assert.notEqual(offer!.token,plan.token)
  return {confirmStartDocker:true,token:offer!.token}
}
const signal = () => new AbortController().signal
const conflict = {statusCode:409}
const tools = async () => ({python:'found' as const})
const fixture = () => realpath(tmpdir()).then(dir => mkdtempDisposable(join(dir,'aw-setup-')))

test('入口只读，确认只能启动一次，拒绝跨项目、夹带参数、旧凭证和保存凭证', async () => {
  await using temp = await fixture()
  const project = await sample(temp.path,'first')
  const second = await sample(temp.path,'second')
  const dataDir = join(temp.path,'data')
  await mkdir(dataDir)
  let launches = 0, checks = 0
  const store = new Store(':memory:')
  const runtime = {name:'fake',installed:true,version:'test'}
  const disabled = () => assert.fail('不能调用模型')
  const agents = nativeAgents({runtimes:{codex:runtime,antigravity:runtime},startRun:disabled,startWrite:disabled})
  const app = await createApp({store,agents,dataDir,defaultProjectPath:project.path,environmentProbes:{
    tools,desktop:{available:async()=>true,start:async()=>{launches++}},
    trialImage:async()=>launches && ++checks >= 2 ? 'found' : 'unavailable',
  }})
  try {
    const base = '/api/projects/'+store.listProjects()[0].id
    const other = '/api/projects/'+store.addProject(second.path).id
    const get = async () => (await app.inject(base+'/preparation')).json<ProjectPreparation>()
    const post = (payload:Record<string,unknown>,root=base,origin='http://localhost:80') => app.inject({
      method:'POST',url:root+'/environment/start-docker',headers:{origin,host:'localhost:80'},payload,
    })
    const old = confirm(await get())
    const plan = await get()
    const body = confirm(plan)
    assert.equal((await post(old)).statusCode,409)
    assert.equal((await post(body,other)).statusCode,409)
    assert.equal((await post(body,base,'http://else.invalid')).statusCode,403)
    assert.equal((await post({...body,token:plan.token})).statusCode,409)
    assert.equal((await post({...body,confirmStartDocker:false})).statusCode,400)
    assert.equal((await post({...body,path:'C:/other'})).statusCode,400)
    assert.equal(launches,0)
    const replies = await Promise.all([post(body),post(body)])
    assert.deepEqual(replies.map(r => r.statusCode).sort(),[200,409])
    assert.deepEqual(replies.find(r=>r.statusCode===200)!.json(),{outcome:'ready'})
    assert.equal(launches,1)
    assert.equal((await post(body)).statusCode,409)
    assert.equal((await get()).profile?.environment?.setup,undefined)
    assert.deepEqual(await readdir(project.path),['dns_rule_engine'])
    assert.equal(store.listSessions().length,0)
  } finally { await app.close();store.close() }
})

test('缺镜像、工具不确定、已正常连接或没有已安装程序都不主动启动', async () => {
  await using temp = await fixture()
  const project = await sample(temp.path,'task')
  let state:TrialImageStatus = 'unavailable'
  let installed = false, launches = 0
  const setup = environmentSetup({tools,trialImage:async()=>state,desktop:{
    available:async()=>installed,start:async()=>{launches++},
  }})
  assert.equal((await setup.prepare(project)).profile?.environment?.setup,undefined)
  installed = true
  for (const current of ['found','no-image','unknown','unsupported'] as const) {
    state = 'unavailable'
    const body = confirm(await setup.prepare(project))
    state = current
    const result = setup.start(project,body,signal())
    if (current === 'found' || current === 'no-image') {
      assert.equal((await result).outcome,current === 'found' ? 'ready' : 'no-image')
    } else await assert.rejects(result,conflict)
    assert.equal((await setup.prepare(project)).profile?.environment?.setup,undefined)
  }
  state = 'unavailable'
  const body = confirm(await setup.prepare(project))
  installed = false
  await assert.rejects(setup.start(project,body,signal()),conflict)
  assert.equal(launches,0)
})

test('过期、切换目录或取消后不执行，发生底层错误不暴露系统信息', async () => {
  await using temp = await fixture()
  const project = await sample(temp.path,'first')
  const other = await sample(temp.path,'second')
  let time=0, launches=0
  const setup = environmentSetup({tools,trialImage:async()=>'unavailable',desktop:{
    available:async()=>true,start:async()=>{launches++;throw Error('PRIVATE_PATH')},
  }},{now:()=>time})
  const old = confirm(await setup.prepare(project))
  time += 301_000
  await assert.rejects(setup.start(project,old,signal()),conflict)
  const wrong = confirm(await setup.prepare(project))
  await assert.rejects(setup.start({...project,path:other.path},wrong,signal()),conflict)
  const changed = confirm(await setup.prepare(project))
  await writeFile(join(project.path,'start.cmd'),'@echo off')
  await assert.rejects(setup.start(project,changed,signal()),conflict)
  await assert.rejects(setup.start(project,confirm(await setup.prepare(project)),AbortSignal.abort()),conflict)
  assert.equal(launches,0)
  await assert.rejects(setup.start(project,confirm(await setup.prepare(project)),signal()),
    (err:Error)=>!err.message.includes('PRIVATE_PATH') && err.message.includes('Docker Desktop'))
  assert.equal(launches,1)
})

test('跨项目只启动一次，停止等待后不重复启动，超时后可重新检查', async () => {
  await using temp = await fixture()
  const first = await sample(temp.path,'first'), second = await sample(temp.path,'second')
  const controller = new AbortController()
  const launched = Promise.withResolvers<void>()
  let launches=0,time=0
  const setup = environmentSetup({tools,trialImage:async()=>'unavailable',desktop:{
    available:async()=>true,start:async()=>{launches++;launched.resolve()},
  }},{pollMs:10,waitMs:150,now:()=>time})
  const body = confirm(await setup.prepare(first))
  const other = confirm(await setup.prepare(second))
  const pending = setup.start(first,body,controller.signal)
  await assert.rejects(setup.start(second,other,signal()),conflict)
  await launched.promise
  controller.abort()
  assert.equal((await pending).outcome,'unknown')
  assert.equal((await setup.prepare(second)).profile?.environment?.setup,undefined)
  assert.equal(launches,1)
  time+=61_000
  const retry = confirm(await setup.prepare(first))
  assert.equal((await setup.start(first,retry,signal())).outcome,'timeout')
  assert.equal(launches,2)
})

test('页面断开连接后，服务端停止查询镜像，不再发起第二次启动', {timeout:20_000}, async () => {
  await using temp = await fixture()
  const project = await sample(temp.path,'local')
  const dataDir = join(temp.path,'data')
  await mkdir(dataDir)
  const store = new Store(':memory:')
  const runtime = {name:'fake',installed:true,version:'test'}
  const disabled = () => assert.fail('不能调用模型')
  const agents = nativeAgents({runtimes:{codex:runtime,antigravity:runtime},startRun:disabled,startWrite:disabled})
  const checking = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  let launches = 0
  const app = await createApp({store,agents,dataDir,defaultProjectPath:project.path,environmentProbes:{
    tools,desktop:{available:async()=>true,start:async()=>{launches++}},
    trialImage:async signal => {
      if (!launches) return 'unavailable'
      checking.resolve()
      return new Promise(resolve => signal.addEventListener('abort',()=>{
        stopped.resolve()
        resolve('unknown')
      },{once:true}))
    },
  }})
  const controller = new AbortController()
  try {
    const host = await app.listen({host:'127.0.0.1',port:0})
    const base = host+'/api/projects/'+store.listProjects()[0].id
    const plan = await (await fetch(base+'/preparation')).json() as ProjectPreparation
    const run = fetch(base+'/environment/start-docker',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(confirm(plan)),signal:controller.signal})
    await Promise.race([checking.promise,run.then(r=>assert.fail('意外提前返回 '+r.status))])
    controller.abort()
    await assert.rejects(run,{name:'AbortError'})
    await stopped.promise
    assert.equal(launches,1)
    assert.equal(store.listSessions().length,0)
  } finally { controller.abort();await app.close();store.close() }
})
