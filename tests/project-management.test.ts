import assert from 'node:assert/strict'
import fs, {mkdir, mkdtempDisposable, readFile, realpath, writeFile} from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test, {type TestContext} from 'node:test'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import {workspacePlan} from '../server/worktrees.ts'

const headers = {host:'127.0.0.1:9899',origin:'http://127.0.0.1:9899'}
const unused = (): never => assert.fail('项目管理不应调用助手')

// 精确停在首次读取指定目录的位置，不靠目录大小、磁盘速度或延时制造并发。
async function duringRead<T>(t:TestContext, target:string, start:()=>Promise<T>, check:()=>Promise<void>) {
  const entered=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>()
  const original=fs.realpath
  let paused=false
  const hook=t.mock.method(fs,'realpath',async (...args:Parameters<typeof fs.realpath>)=>{
    if (!paused && args[0]===target) {
      paused=true
      entered.resolve()
      await resume.promise
    }
    return original(...args)
  })
  syncBuiltinESMExports()
  try {
    const request=start()
    try {
      await Promise.race([entered.promise,request.then(()=>assert.fail('请求没有进入目标目录检查'))])
      await check()
    } finally {
      resume.resolve()
      await request
    }
    return request
  } finally {
    hook.mock.restore()
    syncBuiltinESMExports()
  }
}

async function fixture() {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-manage-'))
  const path = join(temp.path,'原项目')
  await mkdir(path)
  await writeFile(join(path,'保留.txt'),'hello')
  const store = new Store(':memory:')
  const fake = {name:'test',installed:false,version:null}
  const agents = nativeAgents({runtimes:{codex:fake,antigravity:fake},startRun:unused,startWrite:unused})
  const opened:string[] = []
  const create = () => createApp({store,agents,dataDir:temp.path,defaultProjectPath:path,
    openFolder:async target=>{opened.push(target)}})
  let app = await create()
  const project = store.listProjects()[0]
  const url = '/api/projects/' + project.id
  const post = (route:string,payload:object,origin:string|undefined=headers.origin) =>
    app.inject({method:'POST', url:url+'/'+route, headers:origin ? {...headers, origin} : {host:headers.host}, payload})
  const state = async () => (await app.inject('/api/state')).json()
  return {path,store,opened,project,url,post,state,temp:temp.path,get app(){return app},
    async restart(){await app.close();app=await create()},
    async [Symbol.asyncDispose](){await app.close();store.close();await temp[Symbol.asyncDispose]()}}
}

test('按需检查目录和统计文件大小，打开操作只接收本机工作台已登记的路径', async () => {
  await using f = await fixture()
  const {path} = f
  const info = await f.app.inject(f.url+'/location')
  assert.equal(info.statusCode,200)
  assert.deepEqual(info.json(),{path,location:'available',tasks:0,sessions:0,busy:false})
  assert.equal((await f.state()).canOpenFolder,true)
  assert.deepEqual((await f.post('size',{path})).json(),{bytes:5,files:1,partial:false})
  assert.deepEqual(f.opened,[])
  for(const route of ['open-folder','size','visibility','relink']) {
    assert.equal((await f.post(route,{path},'')).statusCode,403)
    assert.equal((await f.post(route,{path},'https://example.com')).statusCode,403)
  }
  assert.equal((await f.post('open-folder',{path:f.temp})).statusCode,409)
  assert.equal((await f.post('open-folder',{path,other:'x'})).statusCode,400)
  assert.deepEqual(f.opened,[])
  assert.equal((await f.post('open-folder',{path})).statusCode,200)
  assert.deepEqual(f.opened,[path])
  assert.equal((await f.app.inject('/api/projects/unknown/location')).statusCode,404)
})

test('移除需要确认和匹配路径，重启仍能还原项目及会话任务，重新添加也会恢复',async()=>{
  await using f = await fixture()
  const {path,project}=f
  const session=f.store.createSession(project.id,'A','保留会话')
  const task=f.store.tasks.create(project.id,'保留任务','需求','测试','a'.repeat(40),'main')
  const remove = {path,removed:true,confirm:true}
  for(const request of [{path,removed:true},{...remove,confirm:false},{...remove,removed:'true'},{...remove,deleteFiles:true}]) {
    assert.equal((await f.post('visibility',request)).statusCode,400)
  }
  assert.equal((await f.post('visibility',{...remove,path:f.temp})).statusCode,409)
  assert.equal((await f.state()).projects.length,1)
  assert.equal((await f.post('visibility',remove)).statusCode,200)
  await f.restart()
  const state = await f.state()
  assert.deepEqual(state.projects,[])
  assert.equal(state.defaultProjectPath,'')
  assert.deepEqual(state.removedProjects,[{...project}])
  assert.equal(await readFile(join(path,'保留.txt'),'utf8'),'hello')
  assert.equal(f.store.tasks.list(project.id)[0].id,task.id)
  assert.equal(f.store.listSessions()[0].id,session.id)
  assert.equal((await f.post('visibility',{...remove,removed:false})).statusCode,200)
  assert.deepEqual((await f.state()).projects,[{...project}])
  assert.equal((await f.post('visibility',remove)).statusCode,200)
  const readd = await f.app.inject({method:'POST',url:'/api/projects',headers,payload:{path}})
  assert.equal(readd.json().id,project.id)
  assert.deepEqual((await f.state()).removedProjects,[])
  assert.equal((await f.state()).defaultProjectPath,path)
})

test('正在准备副本时阻止移除，操作失败后保留项目', async()=>{
  await using f=await fixture()
  const task=f.store.tasks.create(f.project.id,'任务','需求','测试','b'.repeat(40),'main')
  f.store.tasks.claim(task.id)
  assert.equal((await f.app.inject(f.url+'/location')).json().busy,true)
  assert.equal((await f.post('visibility',{path:f.path,removed:true,confirm:true})).statusCode,409)
  assert.equal((await f.state()).projects.length,1)
})

test('统计大小或检查副本时禁止其他页面移除和修复同一项目，结束后可继续管理',async t=>{
  await using f=await fixture()
  const {path,store,project}=f
  const task=store.tasks.create(project.id,'任务','需求','检查','b'.repeat(40),'main')
  const plans=(['A','B'] as const).map(slot=>({slot,...workspacePlan(join(f.temp,'worktrees'),task.id,slot)}))
  store.tasks.claim(task.id)
  store.tasks.finish(task.id,plans)
  await mkdir(plans[0].path,{recursive:true})
  const inventory=(await f.app.inject(f.url+'/copies')).json()
  const copy={path,taskId:task.id,key:inventory.groups[0].copies[0].key}
  const remove={path,removed:true,confirm:true}
  const repair={previousPath:path,path:f.temp,confirm:true}
  const busy=async()=>(await f.app.inject(f.url+'/location')).json().busy
  for (const [route,target,body] of [['size',path,{path}],['copies/check',plans[0].path,copy]] as const) {
    const result=await duringRead(t,target,()=>f.post(route,body),async()=>{
      assert.equal(await busy(),true)
      assert.equal((await f.post('visibility',remove)).statusCode,409)
      const blocked=await f.post('relink',repair)
      assert.equal(blocked.statusCode,409)
      assert.match(blocked.json().error,/正在检查|使用中/)
      assert.deepEqual((await f.state()).removedProjects,[])
    })
    assert.equal(result.statusCode,200,result.body)
    assert.equal(await busy(),false)
  }
  // 原目录仍可访问，修复预检应失败，但不可留下锁。
  assert.equal((await f.post('relink',repair)).statusCode,409)
  assert.equal((await f.post('size',{path})).statusCode,200)
  assert.equal((await f.post('visibility',remove)).statusCode,200)
})

test('修复在首次异步核对前就独占项目，不影响其他项目，成功后可扫描新位置',async t=>{
  await using f=await fixture()
  const previousPath=join(f.temp,'原位置缺失')
  const project=f.store.addProject(previousPath)
  const path=join(f.temp,'新位置')
  await mkdir(path)
  const url='/api/projects/'+project.id
  const post=(route:string,payload:object)=>f.app.inject({method:'POST',url:url+'/'+route,headers,payload})
  const repair=()=>post('relink',{previousPath,path,confirm:true})
  // 缺失路径的统计会失败，随后必须能直接发起修复。
  assert.equal((await post('size',{path:previousPath})).statusCode,409)
  assert.equal((await f.app.inject(url+'/location')).json().busy,false)
  const result=await duringRead(t,path,repair,async()=>{
    assert.equal((await f.app.inject(url+'/location')).json().busy,true)
    for (const [route,payload] of [['size',{path:previousPath}],['copies/check',{path:previousPath,taskId:'old',key:'a'.repeat(64)}]] as const) {
      const blocked=await post(route,payload)
      assert.equal(blocked.statusCode,409)
      assert.match(blocked.json().error,/正在检查/)
    }
    assert.equal((await post('visibility',{path:previousPath,removed:true,confirm:true})).statusCode,409)
    assert.equal((await f.post('size',{path:f.path})).statusCode,200)
  })
  assert.equal(result.statusCode,200,result.body)
  assert.equal(result.json().path,path)
  assert.equal((await post('size',{path})).statusCode,200)
  assert.equal((await f.app.inject(url+'/location')).json().busy,false)
})

test('会话运行中阻止移除和修复，运行结束后允许重新检查',async()=>{
  await using f=await fixture()
  const session=f.store.createSession(f.project.id,'A','使用中')
  const {runId}=f.store.startRun(session.id,'测试')
  const check=async()=>(await f.app.inject(f.url+'/location')).json()
  assert.equal((await check()).busy,true)
  assert.equal((await f.post('visibility',{path:f.path,removed:true,confirm:true})).statusCode,409)
  const repair=await f.post('relink',{previousPath:f.path,path:f.temp,confirm:true})
  assert.equal(repair.statusCode,409)
  assert.match(repair.json().error,/正在使用中/)
  f.store.finishRun(session.id,runId,'succeeded','测试完成')
  assert.equal((await check()).busy,false)
  assert.equal((await f.state()).projects.length,1)
})

test('旧目录缺失才能修复，更新后沿用原编号且旧页面不能继续操作',async()=>{
  await using f=await fixture()
  const previousPath=join(f.temp,'已搬走')
  const project=f.store.addProject(previousPath)
  const url='/api/projects/'+project.id
  const path=join(f.temp,'新位置')
  await mkdir(path)
  assert.equal((await f.app.inject(url+'/location')).json().location,'missing')
  const relink=(payload:object)=>f.app.inject({method:'POST',url:url+'/relink',headers,payload})
  assert.equal((await relink({previousPath,path})).statusCode,400)
  const result=await relink({previousPath,path,confirm:true})
  assert.equal(result.statusCode,200,result.body)
  assert.deepEqual(result.json(),{id:project.id,name:'新位置',path})
  assert.equal((await f.app.inject(url+'/location')).json().location,'available')
  const stale=await f.app.inject({method:'POST',url:url+'/open-folder',headers,payload:{path:previousPath}})
  assert.equal(stale.statusCode,409)
  assert.deepEqual(f.opened,[])
})
