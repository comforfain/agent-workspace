import assert from 'node:assert/strict'
import {test, type TestContext} from 'node:test'
import {lookupRequest, manualStartModels, pendingRequest, releaseRequest, reserveRequest} from '../web/manual-request.ts'

function storage(t:TestContext) {
  const saved = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')
  const records = new Map<string,string>()
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:(key:string) => records.get(key) ?? null,
    setItem:(key:string,value:string) => records.set(key,value),
    removeItem:(key:string) => records.delete(key),
  }})
  t.after(() => {
    if (saved) Object.defineProperty(globalThis,'sessionStorage',saved)
    else Reflect.deleteProperty(globalThis,'sessionStorage')
  })
  return records
}

test('同一草稿离开又回来只核对原号，查不到时再次确认复用编号，下一条才换号', t => {
  const records = storage(t)
  const first = reserveRequest('chat.A','compare',false).request!
  assert.deepEqual(Object.keys(first).sort(),['compareRepair','mode','requestId'])
  assert.deepEqual(JSON.parse([...records.values()][0]),first)
  assert.deepEqual(pendingRequest('chat.A'),first)
  assert.equal(pendingRequest('chat.B'),undefined)
  const other = reserveRequest('chat.B','solo',true).request!
  assert.notEqual(first.requestId,other.requestId)
  assert.deepEqual(reserveRequest('chat.A','pair',true),{pending:first})
  assert.deepEqual(reserveRequest('chat.A','pair',true,other.requestId),{pending:first})
  assert.deepEqual(reserveRequest('chat.A','compare',false,first.requestId),{request:first})
  releaseRequest('chat.A',first.requestId)
  const fresh = reserveRequest('chat.A','compare',false).request!
  assert.notEqual(fresh.requestId,first.requestId)
  releaseRequest('chat.A',first.requestId)
  assert.deepEqual(pendingRequest('chat.A'),fresh)
})

test('禁用浏览器存储后同页切换仍使用同一编号', t => {
  storage(t)
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get(){throw new Error('存储不可用')}})
  const first = reserveRequest('denied','pair',true).request!
  assert.deepEqual(reserveRequest('denied','solo',true),{pending:first})
  releaseRequest('denied',first.requestId)
  assert.equal(pendingRequest('denied'),undefined)
})

test('仅保存后丢失回信仍能找回 A/B 的模型和档位，不保存启动授权和额外参数', t => {
  storage(t)
  const choices = {A:{agentId:'codex',model:'one',reasoningEffort:'low'},B:{agentId:'codex'}}
  const selection = {...choices,A:{...choices.A, extra:'omit'}, confirmWrite:true}
  const first = reserveRequest('save-only','pair',true,undefined,selection).request!
  assert.deepEqual(pendingRequest('save-only'),{requestId:first.requestId,mode:'pair',compareRepair:true,models:choices})
  releaseRequest('save-only', first.requestId)
  assert.equal(pendingRequest('save-only'),undefined)
})

test('直接开始后丢失回信，按实际分工找回模型和档位，不保存请求正文或启动授权', t => {
  const records = storage(t)
  const A = {agentId:'codex',model:'one',reasoningEffort:'low'}
  const B = {agentId:'codex'}
  const commands = {
    solo:{mode:'solo',writer:B,confirmWrite:true,retryRunId:undefined},
    pair:{writer:A,reviewer:B,confirmWrite:true,confirmReview:true,confirmRepair:true,seedHash:'omit',retryRunId:'omit'},
    compare:{assignments:{A,B:{agentId:'codex',model:'two'}},confirmWrite:true,confirmRepair:false},
  }
  const expected = {solo:{A:B},pair:{A,B},compare:{A,B:{agentId:'codex',model:'two'}}}
  for (const mode of ['solo','pair','compare'] as const) {
    const models = manualStartModels(mode,commands[mode])
    assert.deepEqual(models,expected[mode])
    const compareRepair = mode !== 'compare'
    const {requestId} = reserveRequest(mode,mode,compareRepair,undefined,models).request!
    const saved = {mode,requestId,compareRepair,models:expected[mode]}
    assert.deepEqual(JSON.parse([...records.values()][0]),saved)
    assert.deepEqual(pendingRequest(mode),saved)
    releaseRequest(mode,requestId)
  }
})

test('启动时只提取当前分工的模型，拒绝缺少确认、分工错位或无效选择', () => {
  const writer = {agentId:'codex'}
  const pair = {writer,reviewer:writer,confirmWrite:true,confirmReview:true,confirmRepair:true}
  const compare = {assignments:{A:writer,B:writer},confirmWrite:true,confirmRepair:true}
  assert.deepEqual(manualStartModels('compare',compare),compare.assignments)
  assert.deepEqual(manualStartModels('pair',{...pair,writer:{...writer,extra:'omit'}}),compare.assignments)
  for (const body of [null,compare,{...pair,confirmWrite:false},{...pair,confirmReview:false},
    {...pair,confirmRepair:false},{...pair,mode:'solo'},{...pair,reviewer:{agentId:''}},
    {...pair,writer:{agentId:'codex',model:' '}},{...pair,writer:{agentId:'codex',reasoningEffort:'low'}}]) {
    assert.throws(() => manualStartModels('pair',body),/分工|模型/)
  }
  assert.throws(() => manualStartModels('solo',pair),/分工|模型/)
  assert.throws(() => manualStartModels('compare',{...compare,confirmRepair:undefined}),/分工|模型/)
  assert.throws(() => manualStartModels('compare',{...compare,assignments:{A:writer}}),/分工|模型/)
  assert.throws(() => manualStartModels('compare',{...compare,assignments:{...compare.assignments,C:writer}}),/分工|模型/)
  assert.throws(() => manualStartModels('invalid' as 'pair',pair),/分工|模型/)
})

test('核对只按项目和编号读取，不把连接错误和异常响应当作任务不存在', async () => {
  const signal = new AbortController().signal
  const id = crypto.randomUUID()
  let reads = 0
  const check = (taskId:unknown) => lookupRequest('one/two',id,signal,async <T>(path:string,body?:unknown,abort?:AbortSignal) => {
    assert.equal(path,'/projects/one%2Ftwo/task-requests/'+id)
    assert.equal(body,undefined)
    assert.equal(abort,signal)
    reads++
    return {taskId} as T
  })
  assert.equal(await check(null),null)
  const task = crypto.randomUUID()
  assert.equal(await check(task),task)
  for (const value of [undefined,'',123,'bad-id']) await assert.rejects(check(value),/无法确认/)
  assert.equal(reads,6)
  await assert.rejects(lookupRequest('p','',signal,async()=>assert.fail('坏编号不能请求')),/编号无效/)
  await assert.rejects(lookupRequest('p',id,signal,async()=>{throw new TypeError('断线')}),/断线/)
})
