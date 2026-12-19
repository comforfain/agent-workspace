import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {createRepair, repairRequestKey, repairFingerprint, pendingRepair, type RepairRequest} from '../web/repair-request.ts'
import {loadComponent} from './render-component.ts'

const {RepairEditor} = await loadComponent<typeof import('../web/repair-editor.tsx')>('web/repair-editor.tsx')
function draft(applied=false):RepairRequest {
  const taskId = crypto.randomUUID()
  return {taskId,projectId:'project',slot:'B',feedback:'  点清空后列表没有刷新。 ',
    target:{taskId,mode:'competition',candidateId:crypto.randomUUID(),executionId:crypto.randomUUID(),snapshotHash:'a'.repeat(64)},
    ...(applied && {applied:{title:'修复 · 方案 B',mergeCommit:'b'.repeat(40)}})}
}

function storage(t:TestContext) {
  const records = new Map<string,string>()
  const saved = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:(key:string)=>records.get(key) ?? null,
    setItem:(key:string,value:string)=>records.set(key,value),
    removeItem:(key:string)=>records.delete(key),
  }})
  t.after(()=>{
    if (saved) Object.defineProperty(globalThis,'sessionStorage',saved)
    else Reflect.deleteProperty(globalThis,'sessionStorage')
  })
  return records
}

const keyFor = (input:RepairRequest)=>repairFingerprint(repairRequestKey(input))
const previous = async (input:RepairRequest)=>pendingRepair(await keyFor(input))?.requestId

test('两种新建在提交前只保留内容摘要和编号，匹配回执后清除，下次确认会新建独立任务',async t=>{
  const records = storage(t)
  for (const applied of [false,true]) {
    const input = draft(applied)
    const {taskId,target} = input
    const id = crypto.randomUUID()
    const calls:string[] = []
    const feedback = input.feedback.trim()
    const numbers = new Set<string>()
    const send = async <T>(path:string,body?:unknown) => {
      calls.push(path)
      const {requestId} = body as {requestId:string}
      assert.match(requestId,/^[a-f0-9-]{36}$/)
      assert.deepEqual(body,{...target,feedback,confirm:true,...input.applied,requestId})
      assert.deepEqual([...records],[[await keyFor(input),requestId]])
      assert.doesNotMatch(JSON.stringify([...records]),/点清空|修复|方案|project|demo/)
      numbers.add(requestId)
      return {id,requestId} as T
    }
    for (let i=0;i<2;i++) {
      assert.equal(await createRepair(input,undefined,send),id)
      assert.equal(await previous(input),undefined)
      assert.equal(records.size,0)
    }
    assert.equal(numbers.size,2)
    assert.deepEqual(calls,Array(2).fill('/tasks/'+taskId+(applied ? '/repair-applied' : '/continue')))
  }
})

test('首次明确拒绝清理编号，断线、超时、服务端异常、空回执和无效编号均不自动重发',async t=>{
  const records = storage(t)
  const rejected = draft()
  records.set(await keyFor(rejected),'invalid')
  const reason = Object.assign(new Error('请缩短说明'),{status:400})
  await assert.rejects(createRepair(rejected,undefined,async()=>{throw reason}),/请缩短说明/)
  assert.equal(await previous(rejected),undefined)
  assert.equal(records.size,0)
  const other = draft()
  await assert.rejects(createRepair({...other,taskId:'other'},undefined,async()=>assert.fail()),/任务|版本/)
  assert.equal(await previous(other),undefined)
  for (const response of [new TypeError(),new SyntaxError(),Object.assign(new Error(),{status:504}),
    Object.assign(new Error(),{status:408}),null,{}, {id:'../other'}, {id:''}, 'original']) {
    const input = draft()
    let calls = 0
    const send = async <T>()=>{
      calls++
      if (response instanceof Error) throw response
      return (response === 'original' ? {id:input.taskId} : response) as T
    }
    assert.equal(await createRepair(input,undefined,send),undefined)
    assert.ok(await previous(input))
    assert.equal(await createRepair(input,undefined,send),undefined)
    assert.equal(calls,1)
  }
})

test('缺少编号、错号、原任务编号或回执绑定其他来源时，不能跳转或换号',async()=>{
  for (const extra of [{requestId:undefined},{requestId:crypto.randomUUID()},{projectId:'other'},{choice:'A'},
    {snapshotHash:'other'},{sourceTaskId:crypto.randomUUID()},{applied:true},'original']) {
    const input = draft()
    let sent:string|undefined
    assert.equal(await createRepair(input,undefined,async <T>(_path:string,body?:unknown)=>{
      sent = (body as {requestId:string}).requestId
      return {id:crypto.randomUUID(),requestId:sent,...(typeof extra === 'string' ? {id:input.taskId} : extra)} as T
    }),undefined)
    assert.ok(sent)
    assert.equal(await previous(input),sent)
  }
})

test('换内容、标题、方案、执行或版本可独立创建，改回原要求仍须沿用原编号',async()=>{
  const input = draft(true)
  const trimmed = {...input,feedback:input.feedback.trim(),applied:{...input.applied!,title:' '+input.applied!.title+' '}}
  const changed = {...input,feedback:'另一条要求'}
  let posts = 0
  const lost = async()=>{posts++; throw new TypeError()}
  await createRepair(input,undefined,lost)
  const key = await previous(trimmed)
  assert.ok(key)
  for (const other of [changed,{...input,slot:'A'},{...input,projectId:'other'},{...input,applied:undefined},
    {...input,applied:{...input.applied!,title:'另一份修复'}},
    {...input,target:{...input.target,candidateId:crypto.randomUUID()}},
    {...input,target:{...input.target,executionId:crypto.randomUUID()}},
    {...input,target:{...input.target,snapshotHash:'c'.repeat(64)}},
    {...input,applied:{...input.applied!,mergeCommit:'d'.repeat(40)}}]) {
    assert.equal(await previous(other),undefined)
    await createRepair(other,key,lost)
  }
  assert.equal(posts,1)
  await createRepair(changed,undefined,lost)
  assert.notEqual(await previous(changed),key)
  await createRepair(input,await previous(changed),lost)
  const id = crypto.randomUUID()
  const next = await createRepair(trimmed,key,async <T>(_path:string,body?:unknown)=>{
    posts++
    return {id,requestId:(body as {requestId:string}).requestId,projectId:input.projectId,choice:input.slot,snapshotHash:input.target.snapshotHash,
      sourceTaskId:input.taskId} as T
  })
  assert.equal(next,id)
  assert.equal(posts,3)
  assert.equal(await previous(input),undefined)
  assert.ok(await previous(changed))
})

test('刷新后只读找回原编号，重试遇到冲突仍保留编号，经主动核对成功后才清理',async t=>{
  const records = storage(t)
  for (const applied of [false,true]) {
    const input = draft(applied)
    const key = await keyFor(input)
    const sent:string[] = []
    const id = crypto.randomUUID()
    const send = async <T>(_path:string,body?:unknown)=>{
      const {requestId} = body as {requestId:string}
      sent.push(requestId)
      if (sent.length===1) throw new TypeError()
      if (sent.length===2) throw Object.assign(new Error('编号冲突'),{status:409})
      return {requestId,id} as T
    }
    await createRepair(input,undefined,send)
    // 重新加载模块，内存不沿用，只有同一标签页的会话存储还在。
    const fresh:typeof import('../web/repair-request.ts') = await import('../web/repair-request.ts?'+crypto.randomUUID())
    const retry = fresh.pendingRepair(key)
    assert.deepEqual(retry,{requestId:sent[0],temporary:false})
    assert.equal(await fresh.createRepair(input,undefined,send),undefined)
    assert.equal(sent.length,1)
    await assert.rejects(fresh.createRepair(input,retry.requestId,send),/编号冲突/)
    assert.equal(fresh.pendingRepair(key)?.requestId,sent[0])
    assert.equal(await fresh.createRepair(input,retry.requestId,send),id)
    assert.deepEqual(sent,Array(3).fill(sent[0]))
    assert.equal(records.size,0)
    assert.equal(fresh.pendingRepair(key),undefined)
  }
})

test('同内容同时点击不重复发送，浏览器存储禁用时同一页面仍能安全重试',async t=>{
  storage(t)
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get(){throw new Error('存储不可用')}})
  const input = draft()
  const sent:string[] = []
  const id = crypto.randomUUID()
  const send = async <T>(_path:string,body?:unknown)=>{
    const {requestId} = body as {requestId:string}
    sent.push(requestId)
    if (sent.length===1) throw new TypeError()
    return {requestId,id} as T
  }
  await Promise.all([createRepair(input,undefined,send),createRepair(input,undefined,send)])
  assert.equal(sent.length,1)
  assert.deepEqual(pendingRepair(await keyFor(input)),{requestId:sent[0],temporary:true})
  const retry = ()=>createRepair(input,sent[0],send)
  assert.deepEqual(await Promise.all([retry(),retry()]),[id,undefined])
  assert.deepEqual(sent,[sent[0],sent[0]])
  assert.equal(await previous(input),undefined)
})

test('发送后浏览器临时禁止存储时仍保留原编号，恢复读写后不会误用已完成的编号',async t=>{
  const records = storage(t)
  const input = draft()
  const key = await keyFor(input)
  const saved = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')!
  await createRepair(input,undefined,async()=>{
    Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get(){throw new Error('存储已禁用')}})
    throw new TypeError()
  })
  const requestId = records.get(key)
  assert.ok(requestId)
  assert.equal(pendingRepair(key)?.requestId,requestId)
  const id = crypto.randomUUID()
  assert.equal(await createRepair(input,requestId,async <T>()=>({id,requestId}) as T),id)
  Object.defineProperty(globalThis,'sessionStorage',saved)
  assert.equal(pendingRepair(key),undefined)
})

test('回执未知时保留输入，说明主动重试只会核对或按原要求保存一次，不自动启动',()=>{
  const never = () => assert.fail()
  function render(options:Partial<Parameters<typeof RepairEditor>[0]>={}) {
    return renderToStaticMarkup(createElement(RepairEditor,{slot:'A',applied:false,items:[],
      edit:{excluded:[],custom:'保留我写的要求'},limit:2000,busy:false,pending:false,
      retry:{temporary:false},change:never,save:never,close:never,...options}))
  }
  const initial = render()
  assert.match(initial,/保留我写的要求.*已保存.*打开原任务.*未保存.*按原要求新建一次.*不会启动助手.*class="primary">核对并继续/s)
  assert.doesNotMatch(initial,/另建|type="checkbox"|多出一条|刷新后/)
  assert.match(initial,/class="secondary">取消/)
  assert.match(render({retry:{temporary:true}}),/刷新后.*任务列表/)
  assert.match(render({retry:undefined,lookupFailed:true}),/无法核对上次的请求.*disabled="">新建修改任务/s)
  for (const options of [{stale:true},{syncing:true},{limit:1},{busy:true}]) {
    assert.match(render(options),/class="primary" disabled=""/)
  }
  assert.doesNotMatch(render({retry:undefined}),/核对并继续|另建|disabled=""/)
})
