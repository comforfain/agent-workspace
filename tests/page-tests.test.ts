import assert from 'node:assert/strict'
import {mkdtempDisposable, readdir, readFile, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import Fastify from 'fastify'
import type {PageTestState} from '../shared/page-tests.ts'
import {registerPageTests} from '../server/page-tests.ts'
import {registerProjectTests} from '../server/project-tests.ts'
import {projectTestStore} from '../server/project-test-store.ts'
import {TestPlanBlocked} from '../server/project-test-plan.ts'

const base = '/api/tasks/test/page-tests/A'
const hash = 'a'.repeat(64)
const url = base + '?snapshotHash=' + hash
const response = (state:PageTestState) => ({planId:state.planId, snapshotHash:hash, confirm:true})
async function finish(read:() => Promise<PageTestState>) {
  for (let i=0; i<80; i++) {
    const state = await read()
    if (state.status !== 'running') return state
    await delay(10)
  }
  throw Error('没有收到测试结果')
}

test('独立确认网页检查，保留 Python 数字，重复点击、传入命令和过期确认均不能启动', async t => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-pages-'))
  const python = projectTestStore(temp.path)
  const old = {total:128, failed:0, skipped:0, files:13, checkedAt:new Date().toISOString()}
  python.save('test/A','version',old)
  const pythonCall = t.mock.fn(async () => {throw Error('不应重新运行 Python')})
  const prepare = t.mock.fn(async () => ({html:'PRIVATE_HTML',script:'PRIVATE_SCRIPT'}))
  const evaluate = t.mock.fn(async () => ({progress:'pass' as const,staleList:'fail' as const,debug:'PRIVATE_LOG'}))
  const open = () => {
    const app = Fastify()
    const projects = registerProjectTests(app,async () => ({extra:2,version:'version',prepare:pythonCall}),
      {dataDir:temp.path,run:pythonCall})
    const pages = registerPageTests(app,async () => ({version:'version',extra:0,prepare}),temp.path,evaluate)
    app.addHook('onClose',async () => {await Promise.all([projects.close(),pages.close()])})
    const read = async () => {
      const result = await app.inject(url)
      assert.equal(result.statusCode,200)
      assert.doesNotMatch(result.body,/PRIVATE/)
      return result.json<PageTestState>()
    }
    const post = (payload:object) => app.inject({method:'POST',url:base,payload})
    return {app,read,post}
  }
  const first = open()
  const ready = await first.read()
  assert.equal(ready.status,'ready')
  assert.equal(prepare.mock.callCount(),0)
  const other = (await first.app.inject(url.replace('page-tests','project-tests'))).json()
  assert.deepEqual(other.report,old)
  assert.equal((await first.post(response(other))).statusCode,409)
  assert.equal((await first.post({...response(ready),script:'fake'})).statusCode,400)
  assert.equal((await first.post({...response(ready),confirm:false})).statusCode,400)
  assert.equal((await first.post(response(ready))).statusCode,202)
  assert.equal((await first.post(response(ready))).statusCode,409)
  const result = await finish(first.read)
  assert.equal(result.report?.progress,'pass')
  assert.equal(result.report?.staleList,'fail')
  assert.equal(evaluate.mock.callCount(),1)
  assert.equal(pythonCall.mock.callCount(),0)
  await first.app.close()

  const second = open()
  const restored = await second.read()
  assert.deepEqual(restored.report,result.report)
  assert.notEqual(restored.planId,result.planId)
  assert.equal((await second.post(response(result))).statusCode,409)
  assert.deepEqual(python.load('test/A','version',2),old)
  await second.app.close()
  const dir = join(temp.path,'page-tests')
  const file = join(dir,(await readdir(dir))[0])
  assert.doesNotMatch(await readFile(file,'utf8'),/PRIVATE|planId|script|html/)
  await writeFile(file,JSON.stringify({version:'version',report:{...restored.report,progress:'ok'}}))
  const third = open()
  assert.equal((await third.read()).status,'ready')
  await third.app.close()
})

test('脚本不存在、来源无法核验、沙箱无法判断时分别处理，避免给出通过结论', async t => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-unknown-'))
  const app = Fastify()
  let scenario = 'absent'
  const pages = registerPageTests(app, async () => {
    if (scenario === 'absent') return
    if (scenario === 'blocked') throw new TestPlanBlocked('无法验证脚本版本。')
    return {version:scenario,extra:0,prepare:async () => ({html:'',script:''})}
  },temp.path,async () => {
    if (scenario === 'broken') throw Error('PRIVATE_LOG')
    return {progress:'unknown',staleList:'pass'}
  })
  app.addHook('onClose', () => pages.close())
  const read = async () => (await app.inject(url)).json<PageTestState>()
  assert.equal((await read()).status,'none')
  scenario = 'blocked'
  assert.equal((await read()).status,'blocked')
  scenario = 'valid'
  const run = async () => {
    const ready = await read()
    assert.equal(ready.status,'ready')
    const started = await app.inject({method:'POST',url:base,payload:response(ready)})
    assert.equal(started.statusCode,202)
    return finish(read)
  }
  assert.equal((await run()).report?.progress,'unknown')
  scenario = 'broken'
  const result = await run()
  assert.equal(result.status,'error')
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_LOG|Docker/)
  await app.close()
})
