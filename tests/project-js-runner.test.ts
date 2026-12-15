import test from 'node:test'
import assert from 'node:assert/strict'
import {runPageTests} from '../server/project-js-runner.ts'

// 合成页面与测试遵循已支持的两条调用顺序。单测无需打开任何用户项目或启动 Node 子进程。
const body = String.raw`
  let jobs = []
  async function start(options) {
    document.status = await fetch('progress')
    jobs = [{status:'success'}]
  }
  async function loadJobs() {
    await Promise.resolve()
    jobs = [{status:'done'}]
  }
  if (typeof require !== 'undefined' || typeof process !== 'undefined' || typeof console !== 'undefined') throw Error()
`
const fixture = String.raw`
  const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict')
  const html = fs.readFileSync('dns_rule_engine/web_ui.html','utf8')
  const page = vm.createContext({window:{},document:{},TextEncoder,setTimeout,
    fetch:async () => 'loaded'})
  const query = code => vm.runInContext(code,page)
  const turn = () => new Promise(resolve => setImmediate(resolve))
  ;(async function verify() {
    query(html.match(/<script>([\s\S]*?)<\/script>/)[1])
    if (process.env.CHECK_OLD_LIST) {
      await query('loadJobs()')
      await turn()
      assert.equal(query('jobs.length'),1)
      return
    }
    await query('start({demo: true})')
    await turn()
    assert.equal(page.document.status,'loaded')
    assert.equal(query('jobs[0].status'),'success')
    assert.ok(await query('loadJobs()') === undefined)
    await query('loadJobs()')
    assert.equal(new TextEncoder().encode('中').length,3)
    assert.equal(new TextEncoder().encode('🌻').length,4)
    assert.equal(typeof process.env.PATH,'undefined')
    console.log('Web UI race checks passed')
  })().catch(e => { console.error(e); process.exitCode=1 })
`
const run = (source = body, script = fixture) =>
  runPageTests('<script>' + source + '</script>',script,new AbortController().signal)
const unknown = {progress:'unknown',staleList:'unknown'}

test('隔离环境实际执行异步文件的两条分支和持续的页面上下文，每条分支分别判定', async () => {
  assert.deepEqual(await run(), {progress:'pass', staleList:'pass'})
  assert.deepEqual(await run(body.replace("'success'","'running'")), {progress:'fail', staleList:'pass'})
  assert.deepEqual(await run(body.replace("[{status:'done'}]","[]")), {progress:'pass', staleList:'fail'})
})

test('没有跑完、断言缺失、打印通过、冒充环境和调用其他接口都不能通过', async () => {
  for (const script of [
    "console.log('Web UI race checks passed'); Promise.resolve()",
    fixture.replace("query(html.match","throw Error('PRIVATE_VALUE');query(html.match"),
    fixture.replace('if (process.env.CHECK_OLD_LIST)',"await new Promise(() => {});if (process.env.CHECK_OLD_LIST)"),
    fixture.replace('node:vm','node:child_process'),
    fixture.replace('dns_rule_engine/web_ui.html','../../private.cfg'),
    fixture.replaceAll('assert.equal(', 'void ('),
    fixture.replace('console.log(', 'throw Error();console.log(').replace("assert.equal(query('jobs.length'),1)","throw Error()"),
  ]) assert.deepEqual(await run(body,script),unknown)
  assert.deepEqual(await run(body + 'throw Error("PRIVATE_VALUE")'),unknown)
  assert.deepEqual(await run(body + 'Promise.reject("PRIVATE_VALUE")'),unknown)
  assert.deepEqual(await run(body + 'void Promise.reject("PRIVATE_VALUE"); 42'),unknown)
  assert.deepEqual(await run(body + 'void Promise.reject("PRIVATE_VALUE").catch(() => {}); 42'),
    {progress:'pass',staleList:'pass'})
  assert.deepEqual(await run(body + 'setTimeout(() => false); setTimeout(async () => {throw Error()})'),unknown)
})

test('输入、执行时间和微任务均有界，停止时不会返回通过', async () => {
  assert.deepEqual(await run('x'.repeat(256 * 1024)),unknown)
  assert.deepEqual(await run(body + 'Promise.resolve().then(function loop(){Promise.resolve().then(loop)})'),unknown)
  const loop = '<script>for(;;){}</script>'
  const cancelled = new AbortController()
  const check = runPageTests(loop,fixture,cancelled.signal)
  cancelled.abort()
  await assert.rejects(check, {name:'AbortError'})
  await assert.rejects(runPageTests(loop,fixture,cancelled.signal), {name:'AbortError'})
  assert.deepEqual(await runPageTests(loop,fixture,new AbortController().signal),unknown)
})
