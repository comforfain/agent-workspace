import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import { registerComponentPreviews } from '../server/component-routes.ts'
import { ComponentSession, parseComponentAction } from '../server/component-session.ts'
import type { AutomaticCheck } from '../shared/automatic.ts'
import type { PreviewSource } from '../shared/preview.ts'

test('预览只接受绑定动作，拒绝客户端源码、乱序、重复与关闭后的交互', async t => {
  const app = Fastify({logger: false})
  const manager = registerComponentPreviews(app)
  t.after(async () => { await manager.close(); await app.close() })
  const samples = (await app.inject('/api/preview/examples')).json<{items: PreviewSource[]}>().items
  assert.equal(samples.length, 2)
  const [a, b] = samples
  assert.ok(a.componentId && b.componentId && a.componentId !== b.componentId)
  assert.ok(!JSON.stringify(samples).includes('import React'))
  const send = (item: PreviewSource, payload: Record<string, unknown>, suffix = '') =>
    app.inject({method: 'POST', url: '/api/preview/components/' + item.componentId + suffix, payload})
  const init = {revision: 0, action: null}
  assert.equal((await send(a, {...init, source: 'ignored'})).statusCode, 400)
  assert.equal((await send(a, {revision: 0, action:{id:1, type:'other'}})).statusCode, 400)
  const pair = await Promise.all([send(a, init), send(a, init)])
  assert.deepEqual(pair.map(r=>r.statusCode).sort(), [200,409])
  const page = pair.find(r=>r.statusCode===200)!.json()
  assert.equal(page.revision, 1)
  const id = Number(page.html.match(/aria-label="标为完成，确认首页交互细节"[^>]*data-aw-click="(\d+)"/)?.[1])
  assert.ok(id)
  const click = {revision: 1, action: {type:'click', id}}
  const updated = await send(a, click)
  assert.equal(updated.json().revision, 2)
  assert.match(updated.json().html, /<b>4<\/b> \/ 6 项完成/)
  assert.equal((await send(a, click)).statusCode, 409)
  const second = await send(b, init)
  assert.match(second.json().html, /已完成 3 项/)
  const inspect = (data: object) => app.inject({ method:'POST', url:'/api/preview/check', payload:data })
  const options = { confirmCheck: true, componentIds: [a.componentId, b.componentId] }
  assert.equal((await inspect({...options, confirmCheck: false})).statusCode, 400)
  assert.equal((await inspect({...options, source:'unknown'})).statusCode, 400)
  assert.equal((await inspect({...options, componentIds:[a.componentId, a.componentId]})).statusCode, 400)
  const inspected = await Promise.all([inspect(options), inspect(options)])
  assert.deepEqual(inspected.map(r=>r.statusCode).sort(), [200,409])
  const report = inspected.find(r=>r.statusCode===200)!.json<{checks:AutomaticCheck[]}>()
  assert.deepEqual(report.checks.map(c=>c.slot), ['A','B'])
  assert.ok(report.checks.every(c=>c.ok && c.trials.length === 3 && c.trials.some(t=>t.outcome === 'changed')))
  assert.ok(!JSON.stringify(report).includes('确认首页交互细节'))
  // 试用实例不应消费原会话的交互版本，原版仍为 4/6。
  const filter = Number(updated.json().html.match(/data-aw-click="(\d+)">已完成<\/button>/)?.[1])
  assert.ok(filter)
  const stillOpen = await send(a, {revision:2, action:{type:'click',id:filter}})
  assert.match(stillOpen.json().html, /<b>4<\/b> \/ 6 项完成/)
  assert.equal((await send(a, {}, '/close')).statusCode, 200)
  assert.equal((await inspect(options)).statusCode, 409)
  assert.equal((await send(a, {...click, revision:2})).statusCode, 409)
  await manager.close()
  assert.equal((await send(b, click)).statusCode, 409)
})

test('仅允许短文本、勾选和点击三种输入', () => {
  for (const action of [undefined, [], {id:0,type:'click'}, {id:5,type:'change',value:'a'.repeat(1025)},
    {id:1,type:'click', extra:true}, {id:2,type:'change',value:'x',checked:true}]) {
    assert.throws(() => parseComponentAction(action), {statusCode:400})
  }
  assert.deepEqual(parseComponentAction({id:1,type:'change',checked:false}), {type:'change',id:1,checked:false})
})

test('React 使用本地模块和样式，组件没有宿主环境，死循环只会中断自己的预览', async t => {
  const session = new ComponentSession({
    entry:'src/App.tsx', imports:{'src/App.tsx':{'./title':'src/title.ts', './a.CSS':'src/a.CSS'}},
    modules:{'src/title.ts':'export const title: string = "任务预览"',
      'src/App.tsx':'import {title} from "./title"; import "./a.CSS"; export default function App(){return <p>{title} {[typeof process,typeof fetch,typeof WebSocket].join(",")}</p>}'},
    styles:{'src/a.CSS':'body {margin:0}'},
  })
  const loop = new ComponentSession({entry:'App.tsx', modules:{'App.tsx':'export default function App() { while (true) {} }'}, styles:{}, imports:{}})
  t.after(async () => { await session.close(); await loop.close() })
  const init = await session.render(0,null)
  assert.match(init.html, /任务预览 undefined,undefined,undefined/)
  await assert.rejects(loop.render(0,null), {statusCode:409})
  assert.equal(loop.closed,true)
  assert.equal(session.closed,false)
})
