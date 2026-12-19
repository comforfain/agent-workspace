import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempDisposable,readFile,realpath,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test,{type TestContext} from 'node:test'
import {snapshotHash,type CandidateSnapshot} from '../server/competition-diff.ts'
import type {Fusion} from '../server/competition-store.ts'
import {historicalCopy} from '../server/copy-history.ts'
import {pairStore} from '../server/pair-store.ts'
import {Store} from '../server/store.ts'
import {desktopPlan,iterationPlan} from '../server/worktrees.ts'
import type {AcceptanceRun} from '../shared/acceptance.ts'
import {checkVersion} from '../shared/local-checks.ts'
import type {PairRun} from '../shared/pair.ts'
import {inspectionVersion} from '../shared/preview.ts'
import type {WebIteration} from '../shared/web-versions.ts'

const base = 'a'.repeat(40)
const now = new Date().toISOString()
const digest = (data:Buffer|string) => createHash('sha256').update(data).digest('hex')
const conflict = {statusCode:409}
const files = [{path:'demo.mjs',status:'added' as const,patch:'不能用补丁替代快照'}]

function versionOf(label:string):CandidateSnapshot {
  const content = Buffer.from('\ufeffexport const demo = () => "' + label + '"\r\n')
  const items:CandidateSnapshot['files'] = [{path:'demo.mjs',status:'added',mode:'100644',hash:digest(content),content}]
  return {baseCommit:base,files:items,hash:snapshotHash(base,items)}
}

async function fixture(t:TestContext) {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-history-'))
  const dataDir = temp.path
  const dbPath = join(dataDir,'test.sqlite')
  const store = new Store(dbPath)
  const db = new DatabaseSync(dbPath)
  t.after(async () => { db.close(); store.close(); await temp.remove() })
  const project = store.addProject(join(dataDir,'repo'))
  const {id} = store.tasks.create(project.id,'测试','修改','验证',base,'main')
  store.tasks.claim(id)
  store.tasks.finish(id,(['A','B'] as const).map(slot => ({slot,...desktopPlan(dataDir,id,project.path,slot)})))
  const copy = (slot:string) => store.projectCopies(project.id,id).find(c => c.slot === slot)!
  const read = (slot:string) => historicalCopy(store,dataDir,copy(slot))
  function compete() {
    const round = store.competitions.create(id)
    for (const lane of round.lanes) {
      assert.ok(store.competitions.saveExecution(round.id,{...lane,status:'succeeded',finishedAt:now,files}))
    }
    store.competitions.finish(round)
    return round
  }
  return {store,db,dataDir,project,id,copy,read,compete}
}

test('只认当前任务的登记和基准，未执行或仅有补丁时没有历史改动',async t => {
  const {store,dataDir,read,copy,compete} = await fixture(t)
  assert.equal(await read('A'),undefined)
  compete()
  assert.equal(await read('B'),undefined)
  for (const change of [{path:copy('B').path},{branch:copy('B').branch},{baseCommit:'b'.repeat(40)},
    {id:randomUUID()},{taskId:randomUUID()},{iteration:1}]) {
    await assert.rejects(historicalCopy(store,dataDir,{...copy('A'),...change}),conflict)
  }
})

test('最新非旧版验收按副本核对完整字节，不借用其他槽位或更早的结果',async t => {
  const {store,db,read,compete} = await fixture(t)
  const round = compete()
  const [a,b] = round.candidates
  const suite = {modulePath:'demo.mjs',exportName:'demo',cases:[{name:'检查',args:[],expected:'B'}]}
  function save(label:string,prior:string|null) {
    const snapshot = versionOf(label)
    const manifest = {id:randomUUID(),hash:snapshot.hash,baseCommit:base,
      files:snapshot.files.map(({content,...item}) => ({...item,size:content!.length}))}
    const run:AcceptanceRun = {id:randomUUID(),suite,suiteHash:digest(JSON.stringify(suite)),finishedAt:now,lanes:[
      {candidateId:a.id,executionId:a.executions[0].id,slot:'A',sourceHash:null,elapsedMs:1,passed:0,results:[],error:'未能验收'},
      {candidateId:b.id,executionId:b.executions[0].id,slot:'B',sourceHash:snapshot.files[0].hash,
        snapshot:manifest,elapsedMs:1,passed:0,results:[{status:'failed'}]},
    ]}
    assert.ok(store.competitions.saveAcceptance(round.id,prior,run,new Map([[manifest.id,snapshot]])))
    return {snapshot,run}
  }
  const first = save('初版',null)
  const {snapshot,run} = save('复验',first.run.id)
  assert.equal(await read('A'),undefined)
  assert.deepEqual(await read('B'),{source:'验收快照',snapshot})
  db.prepare('UPDATE acceptance_runs SET legacy=1 WHERE id=?').run(run.id)
  assert.equal(await read('B'),undefined)
  db.prepare('UPDATE acceptance_runs SET legacy=0 WHERE id=?').run(run.id)
  db.prepare('UPDATE acceptance_results SET executionId=? WHERE runId=? AND candidateId=?').run(a.executions[0].id,run.id,b.id)
  await assert.rejects(read('B'),conflict)
  db.prepare('UPDATE acceptance_results SET executionId=? WHERE runId=? AND candidateId=?').run(b.executions[0].id,run.id,b.id)
  db.prepare('UPDATE snapshot_blobs SET content=zeroblob(length(content)) WHERE hash=?').run(snapshot.files[0].hash)
  await assert.rejects(read('B'),conflict)
})

test('网页 A、B、C 和成功的网页优化版各自读取冻结快照，不混用迭代或接受损坏字节',async t => {
  const {store,db,id,project,dataDir,copy,read,compete} = await fixture(t)
  const round = compete()
  const fusion:Fusion = {...round.lanes[0],...desktopPlan(dataDir,id,project.path,'C'),slot:'C',kind:'web',id:randomUUID(),
    keepA:'布局',keepB:'反馈',sourceHashes:{A:versionOf('A').hash,B:versionOf('B').hash},suiteHash:null,baseRunId:null,
    status:'running',model:null,reasoningEffort:null,startedAt:now,finishedAt:null}
  assert.ok(store.competitions.beginFusion(round.id,fusion,new Map(round.candidates.map(c => [c.id,versionOf(c.slot)]))))
  const {candidates} = store.competitions.get(id)!
  const version = inspectionVersion(candidates.map(c => ({candidateId:c.id,executionId:c.executions[0].id,
    snapshotHash:versionOf(c.slot).hash})))!
  assert.ok(store.competitions.saveFusion(round.id,{...fusion,status:'verifying'}))
  const checks = candidates.map(c => ({slot:c.slot,ok:true,detail:'已检查',trials:[]}))
  assert.ok(store.competitions.saveFusion(round.id,{...fusion,status:'succeeded',version,finishedAt:now,files,checks},versionOf('C')))
  for (const slot of ['A','B','C']) assert.deepEqual(await read(slot),{source:'网页方案快照',snapshot:versionOf(slot)})
  const web = store.webVersions
  web.adopt(round.id,version,0,'C')
  const webId = randomUUID()
  const item:WebIteration = {id:webId,baseId:'C',number:1,path:iterationPlan(dataDir,project.path,webId).path,
    request:'优化',status:'running',model:'fixture',reasoningEffort:'low',error:null,startedAt:now,finishedAt:null}
  web.begin(round.id,version,1,item)
  assert.equal(await read('web'),undefined)
  web.update(round.id,version,{...item,status:'verifying'})
  const snapshot = versionOf('优化')
  web.update(round.id,version,{...item,status:'succeeded',finishedAt:now,check:{...checks[0],slot:'优化 1'}},snapshot)
  assert.deepEqual(await read('web'),{source:'网页优化版',snapshot})
  await assert.rejects(historicalCopy(store,dataDir,{...copy('web'),iteration:2}),conflict)
  await assert.rejects(historicalCopy(store,dataDir,{...copy('web'),path:copy('C').path}),conflict)
  db.prepare('UPDATE snapshot_blobs SET content=zeroblob(length(content)) WHERE hash=?').run(snapshot.files[0].hash)
  await assert.rejects(read('web'),conflict)
})

for (const solo of [true,false]) test((solo ? '单人' : '双人') + '只读取 A 末轮原生归档，保留 BOM，不补写记录或接收被替换的包',async t => {
  const {dataDir,id,read} = await fixture(t)
  const history = pairStore(dataDir)
  const agent = {agentId:'codex',model:null,reasoningEffort:null}
  const active:PairRun = {id:randomUUID(),taskId:id,writer:agent,reviewer:solo ? null : agent,
    ...(solo && {mode:'solo'}),stage:'writing',startedAt:now,rounds:[]}
  history.save(active,true)
  const dir = join(dataDir,'pairs',id)
  const record = join(dir,'run.json')
  const before = await readFile(record)
  assert.equal(await read('A'),undefined)
  assert.deepEqual(await readFile(record),before)
  const snapshot = versionOf('归档内容')
  const archiveHash = history.archive(id,snapshot)
  const first = versionOf('首轮')
  const prior = {summary:'首轮',files,snapshotHash:first.hash,archiveHash:history.archive(id,first),
    review:{verdict:'changes' as const,summary:'需要调整',findings:[]}}
  const run:PairRun = {...active,finishedAt:now,stage:solo ? 'written' : 'passed',rounds:[
    ...(solo ? [] : [prior]),
    {summary:'完成',files,snapshotHash:snapshot.hash,archiveHash,localReport:{version:checkVersion,slot:'A',
      snapshotHash:snapshot.hash,checkedAt:now,checks:[]},...(!solo && {review:{verdict:'pass',summary:'通过',findings:[]}})},
  ]}
  history.save(run)
  assert.deepEqual(await read('A'),{source:solo ? '单人修改归档' : '双人协作归档',snapshot})
  assert.equal(await read('B'),undefined)
  const replace = (hash:string) => history.save({...run,rounds:[...run.rounds.slice(0,-1),{...run.rounds.at(-1)!,archiveHash:hash}]})
  replace(prior.archiveHash)
  await assert.rejects(read('A'),conflict)
  const bytes = await readFile(join(dir,archiveHash + '.zip'))
  bytes[bytes.length - 1] ^= 1
  const replaced = digest(bytes)
  await writeFile(join(dir,replaced + '.zip'),bytes)
  replace(replaced)
  await assert.rejects(read('A'),conflict)
})
