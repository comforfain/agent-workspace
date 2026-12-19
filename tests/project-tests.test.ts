import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {mkdtempDisposable, readdir, readFile, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import Fastify from 'fastify'
import {registerProjectTests} from '../server/project-tests.ts'
import {projectTestStore} from '../server/project-test-store.ts'
import {TestPlanBlocked} from '../server/project-test-plan.ts'
import type {ProjectTestCounts} from '../server/project-test-runner.ts'
import type {ProjectTestState} from '../shared/project-tests.ts'

const path = '/api/tasks/task/project-tests/A'
const snapshotHash = 'a'.repeat(64)
const ok = {total:128, failed:0, skipped:0, files:2}
type Run = (signal: AbortSignal) => Promise<ProjectTestCounts>
async function setup(t: TestContext, run: Run, limit = 3000, dataDir?: string) {
  const app = Fastify()
  const input = {version:'first', blocked:false}
  const prepare = t.mock.fn(async () => ({'tests/test_a.py':'LOCAL_TOKEN', 'tests/test_b.py':'LOCAL_TOKEN'}))
  const jobs = registerProjectTests(app, async target => {
    if (input.blocked) throw new TestPlanBlocked('无法核对所选的方案。')
    return {version:input.version + target.snapshotHash + target.slot, extra:2, prepare}
  }, {run:(_, signal) => run(signal), timeout:limit, dataDir})
  app.addHook('onClose', async () => jobs.close())
  t.after(() => app.close())
  const read = async (hash = snapshotHash) => {
    const res = await app.inject(path + '?snapshotHash=' + hash)
    assert.equal(res.statusCode, 200)
    assert.doesNotMatch(res.body, /LOCAL_TOKEN|test_a\.py|test_b\.py/)
    return res.json<ProjectTestState>()
  }
  const start = (state: ProjectTestState, other: Record<string,unknown> = {}, url = path) =>
    app.inject({method:'POST',url,payload:{snapshotHash,planId:state.planId,confirm:true,...other}})
  const finish = async () => {
    for (let i=0; i<80; i++) {
      const state = await read()
      if (state.status !== 'running') return state
      await delay(10)
    }
    throw Error('未能按时完成')
  }
  return {app,input,read,start,finish,prepare,jobs}
}

test('重启只恢复本地统计，不留原文或确认凭证，复验中断和损坏记录均不能当作通过', async t => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-test-summary-'))
  const startApp = (run: Run) => setup(t, run, 3000, temp.path)
  const first = await startApp(async () => ok)
  const state = await first.read()
  assert.equal((await first.start(state)).statusCode,202)
  const completed = await first.finish()
  assert.equal(completed.status,'done')
  await first.app.close()
  const folder = join(temp.path,'project-tests')
  const [file] = await readdir(folder)
  const saved = await readFile(join(folder,file),'utf8')
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(),['report','version'])
  assert.doesNotMatch(saved,/LOCAL_TOKEN|test_a|test_b|planId/)
  const second = await startApp(async () => {throw Error('LOCAL_TOKEN')})
  const restored = await second.read()
  assert.deepEqual(restored.report,completed.report)
  assert.notEqual(restored.planId,completed.planId)
  assert.equal((await second.start(completed)).statusCode,409)
  assert.equal((await second.start(restored)).statusCode,202)
  assert.equal((await second.finish()).status,'error')
  await second.app.close()
  const third = await startApp(async () => ok)
  assert.equal((await third.read()).status,'ready')
  const history = projectTestStore(temp.path)
  const key = 'task/A'
  const {version} = JSON.parse(saved)
  await writeFile(join(folder,file),'bad record')
  assert.equal(history.load(key,version,2),undefined)
  history.save(key,version,{...completed.report!,total:0})
  assert.equal(history.load(key,version,2),undefined)
  history.save(key,version,completed.report)
  assert.equal(history.load(key,version+'stale',2),undefined)
  assert.deepEqual(history.load(key,version,2),completed.report)
})

test('只读计划不取本地文件，拒绝额外参数、未确认、串版和已变化的测试文件', async t => {
  const {app,input,read,start,prepare} = await setup(t, async () => ok)
  const state = await read()
  assert.equal(state.status,'ready')
  assert.equal((await read()).planId,state.planId)
  assert.ok(state.planId)
  assert.equal((await app.inject(path+'?snapshotHash='+snapshotHash+'&file=path')).statusCode,400)
  for (const bad of [{confirm:false}, {confirm:'true'}, {files:['test.py']}, {command:'whoami'}, {snapshotHash:'short'}]) {
    assert.equal((await start(state,bad)).statusCode,400)
  }
  assert.equal((await start(state,{},path+'?x=1')).statusCode,400)
  assert.equal((await start(state,{},path.slice(0,-1)+'B')).statusCode,409)
  assert.equal((await start(state,{snapshotHash:'b'.repeat(64)})).statusCode,409)
  input.version = 'second'
  assert.equal((await start(state)).statusCode,409)
  assert.notEqual((await read()).planId,state.planId)
  input.blocked = true
  assert.equal((await read()).status,'blocked')
  assert.equal(prepare.mock.callCount(),0)
})

test('重复确认仅启动一次，进度可恢复，数字单独保留，过期结果不能沿用', async t => {
  const release = Promise.withResolvers<ProjectTestCounts>()
  const {input,read,start,finish,prepare} = await setup(t, () => release.promise)
  const ready = await read()
  const replies = await Promise.all([start(ready),start(ready)])
  assert.deepEqual(replies.map(r=>r.statusCode).sort(),[202,409])
  assert.equal((await read()).status,'running')
  assert.equal((await read('c'.repeat(64))).status,'blocked')
  release.resolve({...ok, failed:1, skipped:2})
  const done = await finish()
  assert.equal(done.status,'done')
  assert.equal(done.report?.failed,1)
  assert.equal(done.report?.skipped,2)
  assert.deepEqual(await read(),done)
  assert.equal((await start(ready)).statusCode,409)
  assert.equal(prepare.mock.callCount(),1)
  input.version = 'changed'
  assert.equal((await read()).report,undefined)
})

test('测试中途文件变化、不完整统计、异常详情都不能变成成功报告', async t => {
  for (const mode of ['changed','zero','tooMany','partial','error']) {
    const {read,start,finish,input} = await setup(t, async () => {
      if (mode==='changed') input.version = 'changed'
      if (mode==='zero') return {...ok,total:0}
      if (mode==='tooMany') return {...ok,failed:129}
      if (mode==='partial') return {...ok,files:1}
      if (mode==='error') throw Error('LOCAL_TOKEN')
      return ok
    })
    assert.equal((await start(await read())).statusCode,202)
    const state = await finish()
    assert.equal(state.status,mode==='changed' ? 'ready' : 'error')
    assert.equal(state.report,undefined)
  }
})

test('超时和停止服务都会中断执行并等到清理完成', async t => {
  for (const closing of [false,true]) {
    let cleaned = false
    const {read,start,finish,jobs} = await setup(t, signal => new Promise((_,reject) => {
      signal.addEventListener('abort',() => {cleaned = true; reject(Error('LOCAL_TOKEN'))},{once:true})
    }), closing ? 3000 : 40)
    assert.equal((await start(await read())).statusCode,202)
    assert.equal(jobs.busy,true)
    if (closing) await jobs.close()
    assert.equal((await finish()).status,'error')
    assert.equal(jobs.busy,false)
    assert.equal(cleaned,true)
  }
})
