import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import {mkdir, mkdtempDisposable, realpath, readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import {launchManual, type ManualBase, type ManualPlan} from '../web/manual-launch.ts'

const payload = {title:'阅读清单', goal:'给阅读清单加筛选', acceptance:'原来的添加功能仍可用'}
const plan: ManualPlan = {requestId:crypto.randomUUID(),mode:'pair',projectId:'example',payload,expectedBase:{branch:'main',baseCommit:'1'.repeat(40)}}
const task = {...payload,projectId:plan.projectId,id:'demo',status:'awaiting_approval',baseCommit:plan.expectedBase.baseCommit,handoffs:[]}
const prepared = {...task,status:'ready',workspaces:[{slot:'A'},{slot:'B'}]}
const writer = {agentId:'codex',model:'writer',reasoningEffort:'low'}
const reviewer = {...writer,model:'other'}
const commands = {
  solo:{mode:'solo',writer,confirmWrite:true},
  pair:{writer,reviewer,confirmWrite:true,confirmReview:true,confirmRepair:true},
  compare:{assignments:{A:writer,B:reviewer},confirmWrite:true,confirmRepair:false},
}
const noop = () => {}

test('只保存任务不建副本，不发模型参数，确认方式不匹配不请求', async () => {
  const calls:unknown[]=[]
  const post = async <T>(path:string, body?:unknown) => {calls.push({path,body});return task as T}
  assert.deepEqual(await launchManual(plan,{saveOnly:true},noop,post),{task})
  assert.deepEqual(calls,[{path:'/projects/example/tasks',body:{...payload,expectedBase:plan.expectedBase,requestId:plan.requestId}}])
  for (const requestId of ['',undefined]) {
    const missing = {...plan, requestId} as ManualPlan
    await assert.rejects(launchManual(missing,{saveOnly:true},noop,post))
    await assert.rejects(launchManual(missing,{start:commands.pair},noop,post))
  }
  for (const start of [undefined,commands.solo,commands.compare,{...commands.pair,confirmReview:false}]) {
    await assert.rejects(launchManual(plan,{start},noop,post),/分工/)
  }
  assert.equal(calls.length,1)
})

test('三种分工的启动模型不完整时不创建任务，也不发出准备副本的请求', async () => {
  const invalid = {
    solo:{...commands.solo,writer:{agentId:'codex',reasoningEffort:'low'}},
    pair:{...commands.pair,reviewer:{agentId:'codex',model:42}},
    compare:{...commands.compare,assignments:{A:writer,B:{agentId:''}}},
  }
  let calls = 0
  for (const mode of ['solo','pair','compare'] as const) {
    await assert.rejects(launchManual({...plan,mode},{start:invalid[mode]},noop,async <T>()=>{
      calls++
      return task as T
    }),/分工|模型/)
  }
  assert.equal(calls,0)
})

test('工作区没准备好、版本或交接内容改变时只保留已建任务，绝不启动', async () => {
  for (const response of [null,{...prepared,status:'preparing'},{...prepared,workspaces:[{slot:'A'},{slot:'A'}]},
    {...prepared,projectId:'other'},{...prepared,id:'other'},{...prepared,goal:'改了'},{...prepared,handoffs:[{}]},
    {...prepared,baseCommit:'2'.repeat(40)},new TypeError('no connection')]) {
    const paths:string[]=[]
    const result=await launchManual(plan,{start:commands.pair},noop,async <T>(url:string)=>{
      paths.push(url)
      if (paths.length===1) return task as T
      if (response instanceof Error) throw response
      return response as T
    })
    assert.equal(result.task.id,'demo')
    assert.match(result.issue!,/任务已保存.*还没启动/)
    assert.deepEqual(paths,['/projects/example/tasks','/tasks/demo/approve'])
  }
})

test('创建或启动回执丢失时提示核对，不重复发送；并行竞技尊重关闭修复', async () => {
  let creates=0
  await assert.rejects(launchManual(plan,{start:commands.pair},noop,async ()=>{creates++;throw new TypeError()}), /没有收到保存结果.*不会自动重试/)
  assert.equal(creates,1)
  for (const mode of ['solo','pair','compare'] as const) {
    const posts:string[]=[]
    let sent:unknown
    const result=await launchManual({...plan,mode},{start:commands[mode]},noop,async <T>(url:string,body?:unknown)=>{
      posts.push(url)
      if (posts.length<3) return (posts.length===1 ? task : prepared) as T
      sent=body
      throw new TypeError('network')
    })
    assert.match(result.issue!,/核对|原任务/)
    assert.equal(result.task.id,task.id)
    assert.deepEqual(sent,{...commands[mode],expectedHandoffRevision:0})
    assert.deepEqual(posts,['/projects/example/tasks','/tasks/demo/approve','/tasks/demo/'+(mode==='compare'?'competition':'pair')])
  }
})

test('重复确认只找回旧任务，已有副本或新增交接时也不会准备或启动', async () => {
  for (const existing of [task,prepared,{...prepared,handoffs:[{revision:1}]}]) {
    for (const action of [{saveOnly:true},{start:commands.pair}] as const) {
      const paths:string[]=[]
      const result=await launchManual(plan,action,noop,async <T>(url:string)=>{
        paths.push(url)
        return {...existing,replayed:true} as T
      })
      assert.equal(result.task.id,existing.id)
      assert.match(result.issue!,/已保存|已找回/)
      assert.equal(result.receipt,undefined)
      assert.deepEqual(paths,['/projects/example/tasks'])
    }
  }
})

async function preparedProject(t:TestContext) {
  const temp=await mkdtempDisposable(join(await realpath(tmpdir()),'aw-start-'))
  const project=join(temp.path,'demo')
  const dataDir=join(temp.path,'data')
  const desktopRoot=join(temp.path,'work')
  await Promise.all([project,dataDir].map(path=>mkdir(path)))
  const store=new Store(':memory:')
  const runtime={name:'fixture',installed:true,version:'test'}
  const calls:string[]=[]
  const agents=nativeAgents({
    runtimes:{codex:runtime,antigravity:runtime},
    models:[writer,reviewer].map(item=>({model:item.model,efforts:['low']})),
    startRun(){return assert.fail('模拟写入尚未结束，不能启动审查')},
    startWrite(input){
      calls.push(input.cwd)
      const pending=Promise.withResolvers<{ok:false;cancelled:true}>()
      return {done:pending.promise,cancel:()=>pending.resolve({ok:false,cancelled:true})}
    },
  })
  const app=await createApp({store,agents,desktopRoot,dataDir,defaultProjectPath:project})
  t.after(async()=>{await app.close();store.close();await temp.remove()})
  const projectId=store.listProjects()[0].id
  const url='/projects/'+projectId+'/preparation'
  const post=async <T>(path:string,body?:unknown)=>{
    const response=await app.inject({method:'POST',url:'/api'+path,payload:body as object})
    assert.ok(response.statusCode<300,path+' '+response.body)
    return response.json<T>()
  }
  const offered=(await app.inject('/api'+url)).json()
  assert.equal(offered.kind,'empty')
  const {branch,baseCommit}=await post<ManualBase>(url,{confirm:true,token:offered.token})
  assert.equal(calls.length,0)
  return {projectId,project,desktopRoot,store,calls,post,expectedBase:{branch,baseCommit}}
}

test('创建已落库但回执丢失，再次确认同一请求只取回原任务，明确重建才会新增', {timeout:60_000},async t=>{
  const {projectId,store,calls,post,expectedBase}=await preparedProject(t)
  const draft={...plan,projectId,expectedBase}
  const paths:string[]=[]
  const submit=()=>launchManual(draft,{start:commands.pair},noop,async <T>(path:string,body?:unknown)=>{
    paths.push(path)
    const response=await post<T>(path,body)
    // 本机已经保存，浏览器在收到任务编号前断线。
    if (paths.length===1) throw new TypeError('lost response')
    return response
  })
  await assert.rejects(submit(),/没有收到保存结果.*不会自动重试/)
  const path='/projects/'+projectId+'/tasks'
  assert.deepEqual(paths,[path])
  const saved=store.tasks.list(projectId)
  assert.equal(saved.length,1)
  const recovered=await submit()
  assert.deepEqual(paths,[path,path])
  assert.equal(recovered.task.id,saved[0].id)
  assert.equal(recovered.task.status,'awaiting_approval')
  assert.match(recovered.issue!,/已保存|已找回/)
  assert.equal(recovered.receipt,undefined)
  assert.equal(store.tasks.list(projectId).length,1)
  assert.equal(calls.length,0)
  const fresh=await launchManual({...draft,requestId:crypto.randomUUID()},{saveOnly:true},noop,post)
  assert.notEqual(fresh.task.id,saved[0].id)
  assert.equal(store.tasks.list(projectId).length,2)
  assert.equal(calls.length,0)
})

for (const mode of ['solo','pair','compare'] as const) {
  test('一次确认完成空项目的任务创建、副本准备和模拟启动 · '+mode,{timeout:60_000},async t=>{
    const {projectId,project,desktopRoot,store,calls,post,expectedBase}=await preparedProject(t)
    const steps:string[]=[]
    const result=await launchManual({projectId,mode,payload,expectedBase,requestId:crypto.randomUUID()},
      {start:commands[mode]},stage=>steps.push(stage),post)
    assert.equal(result.issue,undefined)
    assert.deepEqual(steps,['saving','preparing','starting'])
    assert.equal(store.tasks.list(projectId).length,1)
    const record=mode==='compare'?result.receipt?.competition:result.receipt?.pair
    assert.equal(record?.taskId,result.task.id)
    assert.deepEqual(await readdir(project),['.git'])
    assert.equal(new Set(calls).size,mode==='compare'?2:1)
    assert.ok(calls.every(dir=>dir.startsWith(desktopRoot)))
  })
}
