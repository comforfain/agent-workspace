import assert from 'node:assert/strict'
import {test} from 'node:test'
import {openResultFolder, type ResultFolder} from '../web/result-folder.ts'

const project = {id:'project/one',path:'D:/项目/清单'}
const copy = {taskId:'task-1',slot:'A',path:'D:/副本/A',branch:'workspace/task-1/A'}
const target:ResultFolder = {project,copy}
const key = 'a'.repeat(64)
const entry = {...copy,key,iteration:null}
const group = {id:copy.taskId,copies:[entry]}
const inventory = {path:project.path,groups:[group]}
const base = '/projects/project%2Fone'
const signal = new AbortController().signal

test('原项目只按项目编号和原路径请求打开，副本使用刚核对的唯一登记编号',async()=>{
  const calls:unknown[] = []
  const send = async <T>(url:string,body?:unknown,current?:AbortSignal)=>{
    calls.push([url,body,current])
    return (body ? {ok:true} : {path:project.path,groups:[
      {id:'other',copies:[{...entry,key:'b'.repeat(64)}]},
      {id:copy.taskId,copies:[{...entry,slot:'B',key:'c'.repeat(64)},entry]},
    ]}) as T
  }
  await openResultFolder({project},signal,send)
  await openResultFolder(target,signal,send)
  assert.deepEqual(calls,[
    [base+'/open-folder',{path:project.path},signal],
    [base+'/copies',undefined,signal],
    [base+'/copies/open-folder',{path:project.path,taskId:copy.taskId,key},signal],
  ])
})

test('项目、任务、槽位、路径、分支、迭代或登记编号对不上时绝不打开其他文件夹',async()=>{
  const versions = [null,{}, {...inventory,path:'D:/旧项目'}, {...inventory,groups:[{...group,id:'other'}]},
    {...inventory,groups:[group,group]}, {...inventory,groups:[{...group,copies:[entry,entry]}]},
    ...[{slot:'B'},{path:'D:/副本/B'},{branch:'old'},{iteration:1},{iteration:undefined},{key:'bad-key'}]
      .map(patch=>({path:project.path,groups:[{...group,copies:[{...entry,...patch}]}]}))]
  for (const version of versions) {
    const calls:string[] = []
    await assert.rejects(openResultFolder(target,signal,async <T>(url:string)=>{
      calls.push(url)
      return version as T
    }),/核对|刷新|重新/)
    assert.deepEqual(calls,[base+'/copies'])
  }
})

test('打开副本时即使接口正常返回也要分清缺失、无效、忙碌、无法核对和不完整回执',async()=>{
  for (const [result,message] of [
    [{state:'missing'},/找不到.*核对|缺失.*检查/],
    [{state:'invalid'},/登记.*核对|无法核实.*检查/],
    [{state:'busy'},/正在使用.*再试|使用中.*重试/],
    [{state:'unknown'},/核对.*权限|检查.*权限/],
    [{state:'modified'},/确认.*查看/],
    [{ok:1},/确认.*查看/],
    [null,/确认.*查看/],
  ] as const) {
    let count = 0
    await assert.rejects(openResultFolder(target,signal,async <T>()=>(++count === 1 ? inventory : result) as T),message)
    assert.equal(count,2)
  }
  await assert.rejects(openResultFolder({project},signal,async <T>()=>({ok:false}) as T),/确认.*查看/)
})

test('连接失败、超时或项目位置改变时给出下一步，不返回技术报错或自动重发',async()=>{
  for (const [cause,message] of [
    [new TypeError('Failed to fetch'),/连接.*重试/],
    [new DOMException('Timeout','TimeoutError'),/超时.*查看/],
    [Object.assign(new Error('项目位置已更新，请重新检查。'),{status:409}),/项目.*重新/],
    [Object.assign(new Error('正在检查这个项目，请稍后重试。'),{status:409}),/正在检查.*重试/],
    [new Error('private failure'),/确认.*查看/],
  ] as const) {
    let count = 0
    await assert.rejects(openResultFolder({project},signal,async()=>{count++;throw cause}),message)
    assert.equal(count,1)
  }
})

test('切走任务后不接受迟到的清单或成功回执，超时前已取消时不发请求',async()=>{
  for (const waitingFor of ['inventory','open'] as const) {
    const controller = new AbortController()
    const calls:string[] = []
    await assert.rejects(openResultFolder(target,controller.signal,async <T>(url:string,body?:unknown)=>{
      calls.push(url)
      if (waitingFor==='inventory' || body) controller.abort()
      return (body ? {ok:true} : inventory) as T
    }),{name:'AbortError'})
    assert.equal(calls.length,waitingFor==='inventory'?1:2)
  }
  const timeout = AbortSignal.abort(new DOMException('Too slow','TimeoutError'))
  await assert.rejects(openResultFolder({project},timeout,async()=>assert.fail('超时后不能再请求打开')),/超时.*查看/)
})

test('底层清单读取迟迟不落定也能响应调用方超时，迟到的清单不会触发打开',{timeout:2000},async()=>{
  const controller = new AbortController()
  const waiting = Promise.withResolvers<unknown>()
  const calls:string[] = []
  const pending = openResultFolder(target,controller.signal,async <T>(url:string)=>{
    calls.push(url)
    return await waiting.promise as T
  })
  controller.abort(new DOMException('Too slow','TimeoutError'))
  await assert.rejects(pending,/超时.*查看/)
  waiting.resolve(inventory)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(calls,[base+'/copies'])
})
