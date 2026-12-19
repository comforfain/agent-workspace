import assert from 'node:assert/strict'
import test from 'node:test'
import {taskReader,type TaskResource} from '../web/task-resource.ts'

const path = '/tasks/task-1/competition'

function fixture(url = path, ignoreAbort = false) {
  const calls:{signal:AbortSignal; resolve:(value:string)=>void; reject:(reason:unknown)=>void}[] = []
  const states:TaskResource<string>[] = []
  const reader = taskReader<string>(url,value=>states.push(value),(request,data,signal) => {
    assert.equal(request,url)
    assert.equal(data,undefined,'只能发起 GET')
    assert.ok(signal)
    return new Promise((resolve,reject) => {
      calls.push({signal,resolve,reject})
      if (!ignoreAbort) signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
    })
  })
  return {reader,calls,states}
}

test('各类进度读取等满 15 秒才取消，超时不冒充成功，下一轮仍可读取',async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000})
  for (const url of [path,'/tasks/task-1','/tasks/task-1/preview/versions','/projects/p/tasks']) {
    const {reader,calls,states} = fixture(url)
    const first = reader.start()
    t.mock.timers.tick(14_999)
    assert.equal(calls[0].signal.aborted,false)
    t.mock.timers.tick(1)
    await first
    assert.equal(calls[0].signal.aborted,true)
    assert.equal(states[0].syncedAt,undefined)
    assert.equal(states[0].data,null)
    assert.match(states[0].error,/进度超时/)
    assert.equal(calls.length,1)
    const next = reader.refresh()
    t.mock.timers.tick(30)
    calls[1].resolve('融合完成')
    await next
    assert.deepEqual(states[1],{path:url,data:'融合完成',error:'',syncedAt:Date.now()})
    reader.stop()
  }
})

test('网页预览卡住时只取消读取，刷新后不接收先前迟到的预览', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {reader,calls,states} = fixture('/tasks/task-1/preview',true)
  const first = reader.start()
  t.mock.timers.tick(15_000)
  assert.equal(calls[0].signal.aborted,true)
  await first
  assert.match(states[0].error,/读取预览超时.*不.*调用/)
  const next = reader.refresh()
  calls[1].resolve('新预览')
  await next
  calls[0].resolve('旧预览')
  await Promise.resolve()
  assert.deepEqual(states.map(state=>state.data),[null,'新预览'])
  reader.stop()
})

test('修复前及优化对比各自限时，失败保留上次页面，局部重试后忽略迟到结果', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  for (const url of ['/tasks/task-1/preview/original/candidate-1','/tasks/task-1/preview/versions/compare/iter-2']) {
    const {reader,calls,states} = fixture(url,true)
    const initial = reader.start()
    calls[0].resolve('已核对的页面')
    await initial
    const slow = reader.refresh()
    t.mock.timers.tick(14_999)
    assert.equal(calls[1].signal.aborted,false)
    t.mock.timers.tick(1)
    assert.equal(calls[1].signal.aborted,true,url)
    await slow
    assert.match(states[1].error,/读取对比超时.*不.*调用/)
    assert.equal(states[1].data,states[0].data)
    assert.equal(states[1].syncedAt,states[0].syncedAt)
    assert.equal(states[1].retryAfter,undefined)
    const next = reader.refresh()
    calls[2].resolve('本次页面')
    await next
    calls[1].resolve('迟到的页面')
    await Promise.resolve()
    assert.deepEqual(states.map(state=>state.data),['已核对的页面','已核对的页面','本次页面'])
    assert.equal(states.at(-1)?.error,'')
    reader.stop()
  }
})

test('采用记录核对超时只提供重读，不把迟到响应当成本次操作回执',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {reader,calls,states} = fixture('/tasks/task-1/result-merge',true)
  const first = reader.start()
  t.mock.timers.tick(15_000)
  assert.equal(calls[0].signal.aborted,true)
  await first
  assert.match(states[0].error,/核对原项目.*超时.*不会重复/)
  const second = reader.refresh()
  calls[1].resolve('最新记录')
  await second
  calls[0].resolve('旧记录')
  assert.deepEqual(states.map(state=>state.data),[null,'最新记录'])
  reader.stop()
})

test('用户刷新后，先发请求迟到的成功或失败都不能覆盖新记录',async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1200})
  const {reader,calls,states} = fixture(path,true)
  const slow = reader.start()
  const stale = reader.refresh()
  const latest = reader.refresh()
  assert.deepEqual(calls.map(item=>item.signal.aborted),[true,true,false])
  t.mock.timers.tick(100)
  calls[2].resolve('B 已完成')
  await latest
  t.mock.timers.tick(100)
  calls[0].resolve('B 执行中')
  calls[1].reject(new Error('旧请求断线'))
  await Promise.all([slow,stale])
  assert.deepEqual(states,[{path,data:'B 已完成',error:'',syncedAt:1300}])
  reader.stop()
})

test('即使读取没有立即响应取消，超时后也会结束本轮等待，迟到的响应不能更新进度',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {reader,calls,states} = fixture(path,true)
  const stalled = reader.start()
  t.mock.timers.tick(15_000)
  await stalled
  assert.match(states[0].error,/超时/)
  const next = reader.refresh()
  calls[1].resolve('已结束')
  await next
  calls[0].resolve('运行中')
  await Promise.resolve()
  assert.deepEqual(states.map(state=>state.data),[null,'已结束'])
  reader.stop()
})

test('写入回执使旧读取失效，之后读取超时和网络失败都保留上次同步时间和内容',async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2000})
  const {reader,calls,states} = fixture()
  const initial = reader.start()
  t.mock.timers.tick(25)
  reader.update('已提交停止请求')
  await initial
  assert.equal(calls[0].signal.aborted,true)
  const timeout = reader.refresh()
  t.mock.timers.tick(15_000)
  await timeout
  const error = reader.refresh()
  calls[2].reject(new Error('无法连接'))
  await error
  assert.deepEqual(states.map(state=>state.data),Array(3).fill('已提交停止请求'))
  assert.deepEqual(states.map(state=>state.syncedAt),[2025,2025,2025])
  assert.match(states[1].error,/超时/)
  assert.equal(states[2].error,'无法连接')
  assert.deepEqual(states.map(state=>state.retryAfter),[undefined,2000,4000])
  reader.stop()
})

test('任务和执行记录首次失败即可提示重读，连续失败间隔封顶，读取器不自行发起请求', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2000})
  for (const url of ['/tasks/task-1',path]) {
    const {reader,calls,states} = fixture(url)
    const first = reader.start()
    calls[0].reject(new TypeError('连接中断'))
    await first
    assert.deepEqual(states[0],{path:url,data:null,error:'连接中断',retryAfter:2000})
    const timeout = reader.refresh()
    t.mock.timers.tick(15_000)
    await timeout
    for (const reason of [new Error('工作台离线'),{status:503},'网络中断']) {
      const next = reader.refresh()
      calls.at(-1)!.reject(reason)
      await next
    }
    assert.deepEqual(states.map(state=>state.retryAfter),[2000,4000,8000,15000,15000])
    assert.ok(states.every(state=>state.data === null && !Object.hasOwn(state,'syncedAt')))
    t.mock.timers.tick(60_000)
    assert.equal(calls.length,5)
    reader.stop()
  }
})

test('成功读取或收到写入回执都重置等待间隔，后续失败保留各自的同步时间',async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000})
  const {reader,calls,states} = fixture(path,true)
  const first = reader.start()
  calls[0].reject(new Error('断线'))
  await first
  t.mock.timers.tick(2000)
  const success = reader.refresh()
  calls[1].resolve('A 已完成')
  await success
  assert.deepEqual(states[1],{path,data:'A 已完成',error:'',syncedAt:3000})
  t.mock.timers.tick(400)
  const failed = reader.refresh()
  calls[2].reject(new Error('断线'))
  await failed
  assert.deepEqual(states[2],{path,data:'A 已完成',error:'断线',syncedAt:3000,retryAfter:2000})
  const stale = reader.refresh()
  reader.update('已请求停止')
  calls[3].reject(new Error('迟到的错误'))
  await stale
  assert.deepEqual(states[3],{path,data:'已请求停止',error:'',syncedAt:3400})
  const last = reader.refresh()
  t.mock.timers.tick(15_000)
  await last
  assert.equal(states.length,5)
  assert.equal(states[4].retryAfter,2000)
  assert.equal(states[4].syncedAt,3400)
  assert.equal(states[4].data,'已请求停止')
  reader.stop()
})

test('只对暂时性 HTTP 错误提供重试时间，遇到不可重试错误不沿用上一次的等待提示',async () => {
  const {reader,calls,states} = fixture()
  for (const status of [408,425,429,500,502,503,504,400,401,403,404,409,422]) {
    const request = calls.length ? reader.refresh() : reader.start()
    calls.at(-1)!.reject(Object.assign(new Error('读取失败'),{status}))
    await request
    assert.equal(Object.hasOwn(states.at(-1)!,'retryAfter'),status >= 500 || [408,425,429].includes(status),String(status))
  }
  reader.stop()
})

test('预览、优化、项目列表、采用回执和历史验收读取失败都不附带自动重读时间',async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  for (const url of ['/tasks/task-1/preview','/tasks/task-1/preview/versions','/projects/p/tasks',
    '/tasks/task-1/result-merge','/tasks/task-1/acceptance/run-1','/tasks/task-1/competition/cancel']) {
    const {reader,calls,states} = fixture(url)
    const request = reader.start()
    t.mock.timers.tick(15_000)
    if (!calls[0].signal.aborted) calls[0].reject(new TypeError('连接中断'))
    await request
    assert.equal(Object.hasOwn(states[0],'retryAfter'),false,url)
    const retry = reader.refresh()
    calls[1].reject(Object.assign(new Error('读取失败'),{status:503}))
    await retry
    assert.equal(Object.hasOwn(states[1],'retryAfter'),false,url)
    reader.stop()
  }
})

test('卸载会取消读取，迟到回执和后台刷新不会改写已离开的任务，重新挂载可以正常读取',async()=>{
  const {reader,calls,states} = fixture(path,true)
  const stale = reader.start()
  reader.stop()
  assert.equal(calls[0].signal.aborted,true)
  reader.update('旧回执')
  await reader.refresh()
  assert.equal(calls.length,1)
  const fresh = reader.start()
  calls[0].resolve('旧结果')
  calls[1].resolve('最新结果')
  await Promise.all([stale,fresh])
  assert.deepEqual(states.map(state=>state.data),['最新结果'])
  reader.stop()
})

test('查看旧验收详情没有进度轮询的超时限制',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {reader,calls,states} = fixture('/tasks/task-1/acceptance/run-1')
  const read = reader.start()
  t.mock.timers.tick(16_000)
  assert.equal(calls[0].signal.aborted,false)
  calls[0].resolve('旧验收报告')
  await read
  assert.equal(states[0].data,'旧验收报告')
  reader.stop()
})
