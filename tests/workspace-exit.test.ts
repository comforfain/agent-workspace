import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createConnection} from 'node:net'
import test, {type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {WebSocket} from 'ws'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'

const url = '/api/workspace/exit'
const headers = {host:'127.0.0.1:4317', origin:'http://127.0.0.1:4317'}
const confirm = {method:'POST' as const, url, headers, payload:{confirm:true}}
async function fixture(t:TestContext, pickFolder?:()=>Promise<null>) {
  const store = new Store(':memory:')
  const runtime = {name:'fixture',installed:false,version:null}
  const agents = nativeAgents({runtimes:{codex:runtime,antigravity:runtime},models:[]})
  const app = await createApp({store, agents, pickFolder})
  t.after(async () => { await app.close(); store.close() })
  return app
}

test('退出只接受本机同源网页明确确认，不允许外站、额外参数或普通链接关闭工作台', async t => {
  const app = await fixture(t)
  for (const origin of [undefined,'null','https://example.invalid','http://127.0.0.1:1234']) {
    const result = await app.inject({...confirm,headers:origin ? {...headers,origin} : {host:headers.host}})
    assert.equal(result.statusCode,403)
  }
  assert.equal((await app.inject(url)).statusCode,404)
  for (const payload of [{}, {confirm:false}, {confirm:'true'}, {confirm:true,force:true}]) {
    assert.equal((await app.inject({...confirm,payload})).statusCode,400)
  }
  assert.equal((await app.inject({...confirm,url:url+'?force=true'})).statusCode,400)
  assert.equal((await app.inject('/api/state')).json().canExitWorkspace,true)
})

test('选择目录期间拒绝退出，操作完成后可正常退出', {timeout:5000}, async t => {
  const opened = Promise.withResolvers<void>()
  const folder = Promise.withResolvers<null>()
  const app = await fixture(t, () => {opened.resolve(); return folder.promise})
  const pick = app.inject({...confirm, url:'/api/projects/pick-folder', payload:{confirmPick:true}}).then(r => r.statusCode)
  await opened.promise
  try {
    assert.equal((await app.inject(confirm)).statusCode,409)
  } finally {folder.resolve(null)}
  assert.equal(await pick,200)
  assert.equal((await app.inject(confirm)).statusCode,200)
})

test('有浏览器预连接时退出仍能返回成功、通知其他标签并及时完成 onClose', {timeout:7000}, async t => {
  const app = await fixture(t)
  const closed = Promise.withResolvers<void>()
  app.addHook('onClose',async () => {closed.resolve()})
  const origin = await app.listen({host:'127.0.0.1',port:0})
  const socket = new WebSocket(origin.replace('http:','ws:') + '/api/events',{origin})
  const messages:string[] = []
  socket.on('message',data => messages.push(JSON.parse(data.toString()).type))
  const disconnected = once(socket,'close')
  await once(socket,'open')
  // 浏览器可能只提前建立 TCP 连接，不发送任何 HTTP 请求。
  const accepted = once(app.server,'connection')
  const spare = createConnection({host:'127.0.0.1', port:Number(new URL(origin).port)})
  try {
    await Promise.all([accepted,once(spare,'connect')])
    const res = await fetch(origin+url,{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify(confirm.payload)})
    assert.equal(res.status,200)
    assert.deepEqual(await res.json(),{ok:true})
    const finished = Promise.all([closed.promise,disconnected]).then(() => true)
    assert.ok(await Promise.race([finished,delay(2000,false,{ref:false})]),'预连接不应阻塞 onClose')
    assert.equal(messages.filter(m => m==='workspace-exit').length,1)
    assert.equal(app.server.listening,false)
  } finally { spare.destroy() }
})

test('关闭时只清理预连接，允许已开始的 HTTP 请求正常返回', {timeout:7000}, async t => {
  const app = await fixture(t)
  const reading = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const closing = Promise.withResolvers<void>()
  app.get('/slow-read', async () => {
    reading.resolve()
    await release.promise
    return {ok:true}
  })
  app.addHook('preClose', async () => { closing.resolve() })
  const origin = await app.listen({host:'127.0.0.1',port:0})
  const response = fetch(origin+'/slow-read',{headers:{connection:'close'}})
  await reading.promise
  const finished = app.close()
  await closing.promise
  release.resolve()
  assert.deepEqual(await (await response).json(),{ok:true})
  await finished
})
