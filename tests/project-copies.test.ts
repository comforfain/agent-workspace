import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir, mkdtempDisposable, readFile, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import type {ArchiveInfo,CopyInventory,CopyVersions} from '../shared/project-copies.ts'
import {createApp} from '../server/app.ts'
import {captureSnapshot,snapshotHash,type CandidateSnapshot} from '../server/competition-diff.ts'
import {archiveBinding} from '../server/copy-actions.ts'
import {saveCopyArchive} from '../server/copy-archive.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import {desktopPlan, git, iterationPlan} from '../server/worktrees.ts'

const unused = ():never=>assert.fail('副本检查不能执行模型')
const headers = {host:'127.0.0.1:4398',origin:'http://127.0.0.1:4398'}

async function fixture(repo=false) {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-api-'))
  const path = join(temp.path,'书架')
  const dataDir = join(temp.path,'data')
  const desktopRoot = join(temp.path,'trees')
  await mkdir(path)
  let base = 'a'.repeat(40)
  if (repo) {
    await git(path,['init','--quiet','--initial-branch=main','--template='])
    await writeFile(join(path,'readme.txt'),'test')
    await writeFile(join(path,'old.txt'),'old')
    await git(path,['add','--force','readme.txt','old.txt'])
    await git(path,['commit','--quiet','-m','base'],['-c','user.name=Test','-c','user.email=test@localhost','-c','commit.gpgSign=false'])
    base = (await git(path,['rev-parse','HEAD'])).trim()
  }
  const database = join(dataDir,'test.sqlite')
  const store = new Store(database)
  const project = store.addProject(path)
  const original = store.tasks.create(project.id,'书架搜索','需求','检查',base,'main')
  const plans = (['A','B'] as const).map(slot=>({slot,...desktopPlan(desktopRoot,original.id,path,slot)}))
  store.tasks.claim(original.id)
  const task = store.tasks.finish(original.id,plans)
  const opened:string[] = []
  const fake = {name:'模拟助手',installed:false,version:null}
  const agents = nativeAgents({runtimes:{codex:fake,antigravity:fake},startRun:unused,startWrite:unused})
  const app = await createApp({store,agents,dataDir,desktopRoot,openFolder:async p=>{opened.push(p)}})
  const url = '/api/projects/'+project.id+'/copies'
  const list = async ()=>(await app.inject(url)).json<CopyInventory>()
  const post = (payload:object,operation='check',origin=headers.origin) =>
    app.inject({method:'POST',url:url+'/'+operation,headers:{...headers,origin},payload})
  const check = (key:string,operation='check')=>post({path,taskId:task.id,key},operation)
  async function versions(key:string) {
    const response = await check(key,'versions')
    assert.equal(response.statusCode,200,response.body)
    return response.json<CopyVersions>()
  }
  async function unchanged() {
    assert.equal((await git(path,['rev-parse','HEAD'])).trim(),base)
    assert.equal((await git(path,['branch','--show-current'])).trim(),'main')
    assert.equal(await git(path,['status','--porcelain']),'')
    assert.equal(await readFile(join(path,'readme.txt'),'utf8'),'test')
    assert.equal(await readFile(join(path,'old.txt'),'utf8'),'old')
  }
  return {store,database,dataDir,project,task,path,plans,desktopRoot,opened,app,url,list,post,check,versions,unchanged,
    async [Symbol.asyncDispose](){await app.close();store.close();await temp[Symbol.asyncDispose]()}}
}

test('按原任务合并候选与登记，区分融合与独立网页迭代，保留未准备任务，列表无需访问 Git',async()=>{
  await using f = await fixture()
  const {store,task,project,path,desktopRoot} = f
  const pending = store.tasks.create(project.id,task.title,'后续需求','检查',task.baseCommit,'main')
  const session = store.createSession(project.id,'A','核对搜索')
  store.tasks.bindSession(task.id,'A',session.id)
  const round = store.competitions.create(task.id)
  const c = desktopPlan(desktopRoot,task.id,path,'C')
  const db = new DatabaseSync(f.database)
  const ids = [randomUUID(),randomUUID()]
  try {
    db.prepare("INSERT INTO candidates(id,roundId,slot,kind,path,branch) VALUES (?,?,'C','fusion',?,?)")
      .run(randomUUID(),round.id,c.path,c.branch)
    db.prepare("INSERT INTO web_adoptions VALUES (?,1,'v','C','hash','now')").run(round.id)
    ids.forEach((id,i)=>db.prepare(`INSERT INTO web_iterations
      (id,roundId,number,revision,adoptionRevision,request,path,status,startedAt,finishedAt,report)
      VALUES (?,?,?,?,1,'调整',?,'failed','now','now','{}')`)
      .run(id,round.id,i+1,i+2,iterationPlan(desktopRoot,path,id).path))
  } finally {db.close()}
  const {groups} = await f.list()
  assert.deepEqual(groups.map(g=>g.id),[pending.id,task.id])
  assert.deepEqual(groups[0].copies,[])
  const copies = groups[1].copies
  assert.deepEqual(copies.map(c=>[c.slot,c.iteration,c.hasSession]),[
    ['A',null,true],['B',null,false],['C',null,false],['web',1,false],['web',2,false],
  ])
  assert.equal(new Set(copies.map(c=>c.key)).size,5)
  assert.deepEqual(copies.slice(3).map(c=>c.branch),ids.map(id=>'agent-workspace/'+id+'/web'))
  assert.deepEqual(await f.list(),{path,groups})
  assert.equal((await f.check(copies[3].key)).json().state,'missing')
  assert.equal((await f.app.inject(f.url)).headers['cache-control'],'no-store')
})

test('拒绝其他来源、跨项目、任意路径、失效清单和未登记操作，项目使用中停止检查',async()=>{
  await using f=await fixture()
  const {task,project,path,store}=f
  const {key}=(await f.list()).groups[0].copies[0]
  const request={path,taskId:task.id,key}
  assert.equal((await f.post(request,'check','https://example.org')).statusCode,403)
  assert.equal((await f.post({...request,copyPath:path})).statusCode,400)
  assert.equal((await f.post({...request,path:f.plans[0].path})).statusCode,409)
  assert.equal((await f.post({...request,key:'..'})).statusCode,400)
  assert.equal((await f.post(request,'remove')).statusCode,404)
  const other = store.addProject(f.desktopRoot)
  const otherUrl='/api/projects/'+other.id+'/copies'
  assert.deepEqual((await f.app.inject(otherUrl)).json().groups,[])
  assert.equal((await f.app.inject({method:'POST',url:otherUrl+'/open-folder',headers,payload:{...request,path:other.path}})).statusCode,409)
  const session = store.createSession(project.id,'A','核对')
  store.tasks.bindSession(task.id,'A',session.id)
  assert.equal((await f.check(key)).statusCode,409)
  const item = (await f.list()).groups[0].copies[0]
  assert.equal(item.hasSession,true)
  assert.notEqual(item.key,key)
  store.startRun(session.id,'测试会话')
  assert.deepEqual((await f.check(item.key)).json(),{state:'busy'})
  assert.deepEqual((await f.check(item.key,'open-folder')).json(),{state:'busy'})
  assert.deepEqual(f.opened,[])
})

test('检查并统计真实工作树，缺失目录不统计也不打开，打开前重验；项目和副本内容保持原样',async()=>{
  await using f = await fixture(true)
  const [a,b] = f.plans
  const [first,second] = (await f.list()).groups[0].copies
  await git(f.path,['worktree','add','-b',a.branch,'--',a.path,f.task.baseCommit])
  const clean = (await f.check(first.key)).json()
  assert.equal(clean.state,'clean')
  assert.ok(clean.size.bytes >= 4)
  assert.equal(clean.size.partial,false)
  await writeFile(join(a.path,'私人笔记.txt'),'important')
  const edited = (await f.check(first.key)).json()
  assert.equal(edited.state,'modified')
  assert.equal(edited.size.bytes-clean.size.bytes,9)
  assert.equal((await f.check(first.key,'open-folder')).json().ok,true)
  assert.equal((await f.check(second.key)).json().state,'missing')
  await mkdir(b.path,{recursive:true})
  await writeFile(join(b.path,'不要读取.txt'),'other')
  assert.deepEqual((await f.check(second.key,'open-folder')).json(),{state:'invalid'})
  assert.deepEqual((await f.check(second.key)).json(),{state:'invalid'})
  assert.deepEqual(f.opened,[a.path])
  assert.equal(await readFile(join(a.path,'私人笔记.txt'),'utf8'),'important')
  assert.equal(await git(f.path,['status','--porcelain']),'')
})

test('缺失副本须有原分支并经确认才能重建，拒绝过期选择、异源请求和覆盖已有文件',async()=>{
  await using f = await fixture(true)
  const b = f.plans[1]
  const {key} = (await f.list()).groups[0].copies[1]
  const body = {path:f.path,taskId:f.task.id,key,source:'base',hash:f.task.baseCommit,confirm:true}
  const blocked = await f.versions(key)
  assert.equal(blocked.missing,true)
  assert.match(blocked.blocked!,/原分支/)
  assert.equal((await f.post(body,'restore')).statusCode,409)
  await git(f.path,['branch',b.branch,f.task.baseCommit])
  const ready = await f.versions(key)
  assert.equal(ready.missing,true)
  assert.equal(ready.blocked,undefined)
  assert.deepEqual(ready.versions,[])
  assert.equal((await f.post(body,'restore','https://example.org')).statusCode,403)
  for (const change of [{confirm:false},{confirm:'true'},{hash:'123'},{source:'other'},{copyPath:b.path}]) {
    assert.equal((await f.post({...body,...change},'restore')).statusCode,400)
  }
  for (const change of [{hash:'b'.repeat(40)},{key:'a'.repeat(64)},{path:b.path}]) {
    assert.equal((await f.post({...body,...change},'restore')).statusCode,409)
  }
  const session = f.store.createSession(f.project.id,'A','检查期间')
  const {runId} = f.store.startRun(session.id,'测试会话')
  assert.equal((await f.post(body,'restore')).statusCode,409)
  f.store.finishRun(session.id,runId,'succeeded','检查结束')
  assert.equal((await f.check(key)).json().state,'missing')
  const restored = await f.post(body,'restore')
  assert.equal(restored.statusCode,200,restored.body)
  assert.deepEqual(restored.json(),{ok:true,restored:0})
  assert.equal((await git(b.path,['branch','--show-current'])).trim(),b.branch)
  assert.equal((await f.check(key)).json().state,'clean')
  await writeFile(join(b.path,'readme.txt'),'后续编辑')
  assert.equal((await f.post(body,'restore')).statusCode,409)
  assert.equal(await readFile(join(b.path,'readme.txt'),'utf8'),'后续编辑')
  await f.unchanged()
})

test('本机归档只保存确认过的版本，重复保存同一份，预览和下载不依赖当前工作区内容',async()=>{
  await using f = await fixture(true)
  const a = f.plans[0]
  const [first,second] = (await f.list()).groups[0].copies
  const request = {path:f.path,taskId:f.task.id,key:first.key}
  await git(f.path,['worktree','add','-b',a.branch,'--',a.path,f.task.baseCommit])
  const file = join(a.path,'readme.txt')
  const content = '已核对的改动'
  const binary = Buffer.from([0,255,65,66,67,1,2,3])
  await writeFile(file,content)
  await writeFile(join(a.path,'新增.dat'),binary)
  const {draft,versions,missing} = await f.versions(first.key)
  assert.ok(draft)
  assert.equal(missing,false)
  assert.deepEqual(versions,[])
  assert.deepEqual(draft.files,[{path:'readme.txt',status:'modified'},{path:'新增.dat',status:'added'}])
  assert.equal(draft.bytes,Buffer.byteLength(content)+binary.length)
  assert.doesNotMatch(JSON.stringify(draft),/已核对的改动/)
  const archive = {...request,hash:draft.hash,confirm:true}
  assert.equal((await f.post({...archive,confirm:false},'archive')).statusCode,400)
  assert.equal((await f.post({...archive,hash:'bad'},'archive')).statusCode,400)
  await writeFile(file,'尚未确认')
  assert.equal((await f.post(archive,'archive')).statusCode,409)
  assert.deepEqual((await f.versions(first.key)).versions,[])
  await writeFile(file,content)
  const saved = await f.post(archive,'archive')
  assert.equal(saved.statusCode,200,saved.body)
  const info = saved.json<ArchiveInfo>()
  assert.equal(info.hash,draft.hash)
  assert.equal(info.files,2)
  assert.equal(info.bytes,draft.bytes)
  assert.deepEqual((await f.post(archive,'archive')).json(),info)
  await writeFile(file,'后续编辑')
  const listed = await f.versions(first.key)
  assert.deepEqual(listed.versions,[{...info,source:'archive',label:'本机归档'}])
  assert.notEqual(listed.draft?.hash,draft.hash)
  const version = {...request,hash:draft.hash,source:'archive'}
  assert.deepEqual((await f.post(version,'preview')).json(),draft)
  assert.equal((await f.post({...version,key:second.key},'download')).statusCode,404)
  const zip = await f.post(version,'download')
  assert.equal(zip.statusCode,200)
  assert.match(String(zip.headers['content-type']),/^application\/zip/)
  assert.match(String(zip.headers['content-disposition']),/^attachment;/)
  assert.equal(zip.rawPayload.readUInt32LE(0),0x04034b50)
  for (const part of ['manifest.json','files/新增.dat',draft.hash,content,binary]) assert.ok(zip.rawPayload.includes(part))
  assert.ok(!zip.rawPayload.includes('后续编辑'))
  assert.equal((await f.post({...version,confirm:true},'restore')).statusCode,409)
  assert.equal(await readFile(file,'utf8'),'后续编辑')
  // 同样大小的损坏数据不会被清单检查发现，但也不能让界面提示这版已安全归档。
  await writeFile(file,content)
  const copy = f.store.projectCopies(f.project.id,f.task.id).find(c=>c.slot==='A')!
  await writeFile(join(f.dataDir,'copy-archives',archiveBinding(f.project,copy),info.hash,'data'),Buffer.alloc(info.bytes))
  const damaged = await f.versions(first.key)
  assert.match(damaged.warning!,/未通过校验/)
  assert.match(damaged.blocked!,/另行备份/)
  assert.equal(damaged.draft,undefined)
  assert.deepEqual(damaged.versions,[])
  await f.unchanged()
})

test('发现敏感内容或暂存区有另一版本时不提供归档，不透露内容或改变暂存区',async()=>{
  await using f = await fixture(true)
  const a = f.plans[0]
  const {key} = (await f.list()).groups[0].copies[0]
  await git(f.path,['worktree','add','-b',a.branch,'--',a.path,f.task.baseCommit])
  const file = join(a.path,'readme.txt')
  const request = {path:f.path,taskId:f.task.id,key,hash:'0'.repeat(64),confirm:true}
  await writeFile(file,'password="test-only-123"')
  const sensitive = await f.versions(key)
  assert.match(sensitive.blocked!,/私密/)
  assert.doesNotMatch(JSON.stringify(sensitive),/test-only/)
  assert.equal(sensitive.draft,undefined)
  assert.equal((await f.post(request,'archive')).statusCode,409)
  await writeFile(file,'staged')
  await git(a.path,['add','--','readme.txt'])
  await writeFile(file,'另一个版本')
  const staged = await f.versions(key)
  assert.match(staged.blocked!,/暂存/)
  assert.equal(staged.draft,undefined)
  assert.equal((await f.post(request,'archive')).statusCode,409)
  assert.deepEqual((await f.versions(key)).versions,[])
  assert.equal(await git(a.path,['show',':readme.txt']),'staged')
  assert.equal(await readFile(file,'utf8'),'另一个版本')
  await f.unchanged()
})

test('从已核实的归档重建缺失 B，保留新增二进制、更改和删除，原项目与归档不变',async()=>{
  await using f = await fixture(true)
  const b = f.plans[1]
  const {key} = (await f.list()).groups[0].copies[1]
  const copy = f.store.projectCopies(f.project.id,f.task.id).find(c=>c.slot==='B')!
  const baseCommit = f.task.baseCommit
  await git(f.path,['branch',b.branch,baseCommit])
  const edited = Buffer.from('编辑后的内容')
  const added = Buffer.from([0,255,3,1,2])
  const digest = (data:Buffer)=>createHash('sha256').update(data).digest('hex')
  const files:CandidateSnapshot['files'] = [
    {path:'old.txt',status:'deleted',mode:'100644',hash:null,content:null},
    {path:'readme.txt',status:'modified',mode:'100644',hash:digest(edited),content:edited},
    {path:'目录/新文件.dat',status:'added',mode:'100644',hash:digest(added),content:added},
  ]
  const snapshot = {baseCommit,files,hash:snapshotHash(baseCommit,files)}
  await saveCopyArchive(f.dataDir,archiveBinding(f.project,copy),snapshot)
  const ready = await f.versions(key)
  assert.equal(ready.missing,true)
  assert.equal(ready.blocked,undefined)
  assert.equal(ready.versions[0].hash,snapshot.hash)
  const selection = {path:f.path,taskId:f.task.id,key,source:'archive',hash:snapshot.hash}
  const preview = await f.post(selection,'preview')
  assert.equal(preview.statusCode,200,preview.body)
  assert.deepEqual(preview.json().files,files.map(({path,status})=>({path,status})))
  assert.equal((await f.post({...selection,source:'history',confirm:true},'restore')).statusCode,409)
  assert.equal((await f.post({...selection,hash:'0'.repeat(64),confirm:true},'restore')).statusCode,404)
  assert.equal((await f.check(key)).json().state,'missing')
  const response = await f.post({...selection,confirm:true},'restore')
  assert.equal(response.statusCode,200,response.body)
  assert.deepEqual(response.json(),{ok:true,restored:3})
  assert.deepEqual(await captureSnapshot(f.path,b,baseCommit),snapshot)
  assert.equal((await f.versions(key)).versions[0].hash,snapshot.hash)
  assert.deepEqual((await f.post(selection,'preview')).json(),preview.json())
  await f.unchanged()
})

test('同版手动归档损坏时，仍可核对并恢复 B 自己的验收快照',async()=>{
  await using f = await fixture(true)
  const {store,task,dataDir,project} = f
  const plan = f.plans[1]
  await git(f.path,['branch',plan.branch,task.baseCommit])
  const round = store.competitions.create(task.id)
  const now = new Date().toISOString()
  const files = [{path:'demo.mjs',status:'added' as const,patch:'只供查看'}]
  for (const lane of round.lanes) {
    assert.ok(store.competitions.saveExecution(round.id,{...lane,status:'succeeded',finishedAt:now,files}))
  }
  store.competitions.finish(round)
  const [a,b] = round.candidates
  const digest = (data:Buffer|string)=>createHash('sha256').update(data).digest('hex')
  const content = Buffer.from('export function demo(){return "B"}\n')
  const changes:CandidateSnapshot['files'] = [{path:'demo.mjs',status:'added',mode:'100644',hash:digest(content),content}]
  const {baseCommit} = task
  const hash = snapshotHash(baseCommit,changes)
  const snapshot = {hash,baseCommit,files:changes}
  const manifest = {id:randomUUID(),hash,baseCommit,files:changes.map(({content,...item})=>({...item,size:content!.length}))}
  const suite = {modulePath:'demo.mjs',exportName:'demo',cases:[{name:'返回文字',args:[],expected:'A'}]}
  assert.ok(store.competitions.saveAcceptance(round.id,null,{
    id:randomUUID(),suite,suiteHash:digest(JSON.stringify(suite)),finishedAt:now,lanes:[
      {candidateId:a.id,executionId:a.executions[0].id,slot:'A',sourceHash:null,elapsedMs:1,passed:0,results:[],error:'无结果'},
      {candidateId:b.id,executionId:b.executions[0].id,slot:'B',sourceHash:digest(content),snapshot:manifest,
        elapsedMs:1,passed:0,results:[{status:'failed'}]},
    ],
  },new Map([[manifest.id,snapshot]])))
  const copy = store.projectCopies(project.id,task.id).find(c=>c.slot==='B')!
  const binding = archiveBinding(project,copy)
  await saveCopyArchive(dataDir,binding,snapshot)
  const [first,second] = (await f.list()).groups[0].copies
  assert.deepEqual((await f.versions(second.key)).versions.map(v=>v.source),['archive'])
  await writeFile(join(dataDir,'copy-archives',binding,hash,'data'),Buffer.alloc(content.length))
  const available = await f.versions(second.key)
  assert.match(available.warning!,/未通过校验/)
  assert.deepEqual(available.versions.map(v=>v.source),['history'])
  const body = {path:f.path,key:second.key,taskId:task.id,source:'history',hash}
  assert.equal((await f.post({...body,key:first.key},'preview')).statusCode,409)
  assert.deepEqual((await f.post(body,'preview')).json().files,[{path:'demo.mjs',status:'added'}])
  const restored = await f.post({...body,confirm:true},'restore')
  assert.equal(restored.statusCode,200,restored.body)
  assert.deepEqual(await captureSnapshot(f.path,plan,baseCommit),snapshot)
  await f.unchanged()
})
