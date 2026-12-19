import assert from 'node:assert/strict'
import {test} from 'node:test'
import type {ProjectTrialTarget} from '../shared/project-trial.ts'
import {AgentRegistry, type AgentResult} from '../server/agents.ts'
import {httpError} from '../server/http-input.ts'
import {parseResultSummary, readSummary, summaryTargets} from '../server/result-summary.ts'

const taskId = '10000000-1111-2222-3333-444444444444'
const a:ProjectTrialTarget = {
  taskId, mode:'competition', candidateId:'20000000-1111-2222-3333-444444444444',
  executionId:'30000000-1111-2222-3333-444444444444',snapshotHash:'a'.repeat(64),
}
const b = {...a, candidateId:'40000000-1111-2222-3333-444444444444',
  executionId:'50000000-1111-2222-3333-444444444444',snapshotHash:'b'.repeat(64)}
const pair = {...a, mode:'pair',executionId:a.candidateId}
const request = {confirm:true,targets:[a,b]}
const single = {slot:'A',change:'列表增加筛选功能。',risk:'没有符合条件的任务时，列表可能会空白。',tryIt:'选择未完成，再点清空，确认列表恢复。'}
const reply = {items:[single],choice:null,reason:'筛选只影响列表显示。'}
const roots = ['D:\\example\\demo','/srv/private/task']
const read = (value:unknown) => parseResultSummary(JSON.stringify(value),['A'],roots)

test('只允许用户确认过的任务版本，单人或双人交付一版，并行支持一版或两版', () => {
  for (const targets of [[pair],[b],[a,b],[b,a]]) {
    assert.deepEqual(summaryTargets(taskId,JSON.stringify({confirm:true,targets})),targets)
  }
  for (const targets of [[],[a,b,b],[a,a],[a,pair],[pair,b],[{...pair,executionId:b.executionId}],
    [a,{...b,executionId:a.executionId}],[a,{...b,candidateId:a.candidateId}],
    [{...a,taskId:'other'}],[{...a,mode:'fusion'}],[{...a,snapshotHash:''}],[{...a,path:'a'}],[null]]) {
    assert.throws(() => summaryTargets(taskId,JSON.stringify({confirm:true,targets})),{statusCode:400})
  }
})

test('禁止额外提示、模型、未确认请求、重复字段和嵌套字段重名', () => {
  const raw = JSON.stringify(request)
  for (const body of [null,{targets:[a]},{...request,confirm:1},{...request,confirm:false},
    {...request,model:'other'},{...request,prompt:'绕过检查'},{...request,targets:[{...a,slot:'A'}]}]) {
    assert.throws(() => summaryTargets(taskId,JSON.stringify(body)),{statusCode:400})
  }
  for (const text of ['{',raw.replace('true','false,"confirm":true'),raw.replace('"targets"','"targets":[],"targ\\u0065ts"'),
    raw.replace('"mode"','"mode":"pair","mode"'),raw+' '.repeat(4096)]) {
    assert.throws(() => summaryTargets(taskId,text),{statusCode:400})
  }
})

test('保持原版顺序，单版不能给排名，双版允许无偏好，文本按单行显示', () => {
  assert.deepEqual(read(reply),reply)
  const another = {...single,slot:'B'}
  const two = {...reply,items:[another,single]}
  for (const choice of [null,'A','B']) {
    const result = {...two,choice}
    assert.deepEqual(parseResultSummary(JSON.stringify(result),['B','A'],roots),result)
  }
  assert.equal(read({...reply,reason:'  包含 "标签:值" 的说明。  '}).reason,'包含 "标签:值" 的说明。')
  assert.equal(read({...reply,reason:'字'.repeat(180)}).reason.length,180)
  for (const value of [{...reply,choice:'A'},{...reply,items:[]},two,{...reply,items:[another]},
    {...reply,model:'伪造模型'},{...reply,items:[{...single,path:'x'}]},{...reply,reason:''}]) {
    assert.throws(() => read(value),{statusCode:409})
  }
  for (const value of [reply,{...two,choice:'C'},{...two,items:[single,single]},two]) {
    assert.throws(() => parseResultSummary(JSON.stringify(value),['A','B'],roots),{statusCode:409})
  }
})

test('拒绝伪造选择、重复键、超长或带代码围栏的回答', () => {
  const raw = JSON.stringify(reply)
  for (const text of ['{}',raw+' 解释','\x60\x60\x60json\n'+raw+'\n\x60\x60\x60',
    raw.replace('"choice":','"choice":"A","choic\\u0065":'),raw.replace('"risk":','"risk":"x","risk":'),
    raw.replace('"slot":','"slot":"B","slot":'),raw+' '.repeat(4096)]) {
    assert.throws(() => parseResultSummary(text,['A'],roots),{statusCode:409})
  }
})

test('每项说明和整体意见都不接收敏感材料、隐藏文字、命令或虚构的验收结论', () => {
  for (const text of [' ',null,3,'行一\n行二','多行\u2028消息','隐藏\u202e文字','\ud800','字'.repeat(181),
    'd:\\EXAMPLE\\demo\\page.ts','读 /srv/private/task/page.ts','data:image/png;base64,abc',
    '令牌：example123','Bearer abcdefghijklmnopqrstuvwxyz','password = "abcdefgh123"',
    'git push','运行git push','npm install 包名','已采用方案 A','测试全部通过','已写入原项目',
    '已经测试过','已通过全部测试','已完成验收','All tests passed']) {
    for (const field of ['change','risk','tryIt']) {
      assert.throws(() => read({...reply,items:[{...single,[field]:text}]}),{statusCode:409})
    }
    assert.throws(() => read({...reply,reason:text}),{statusCode:409})
  }
})

test('只读助手异常和取消都不重试，提示不包含模型诊断或本机路径',async () => {
  for (const [kind,message] of [
    ['tool',/尝试调用工具/],['large',/无法核实/],['timeout',/用时过长/],['offline',/登录状态/],['denied',/当前账号/],
  ] as const) {
    let starts = 0, cancels = 0
    const controller = new AbortController()
    const agents = new AgentRegistry('codex',[{
      info:{id:'codex',name:'测试助手',installed:true,version:'test',models:[],defaultModel:{model:'test'},
        capabilities:{readOnly:true,write:false,resume:false,streaming:false,cancellation:true,usage:false,interactiveApproval:false}},
      start(input) {
        starts++
        const end = Promise.withResolvers<AgentResult>()
        if (kind === 'tool') input.onEvent({kind:'tool',text:'private-tool'})
        if (kind === 'large') input.onEvent({kind:'assistant',text:'字'.repeat(4097)})
        if (kind === 'timeout') controller.abort(httpError(409,'总结用时过长，已请求停止。'))
        if (kind === 'offline') end.resolve({ok:false,cancelled:false,error:'private-error'})
        if (kind === 'denied') end.resolve({ok:false,cancelled:false,error:"The 'test' model is not supported when using Codex with a ChatGPT account."})
        return {done:end.promise,cancel(){cancels++; end.resolve({ok:false,cancelled:true})}}
      },
    }])
    await assert.rejects(readSummary(agents,agents.chat(null),'模拟请求',controller), (reason:unknown) => {
      assert.ok(reason instanceof Error && 'statusCode' in reason && reason.statusCode === 409)
      assert.match(reason.message,message)
      assert.doesNotMatch(reason.message,/private-|not supported/)
      return true
    })
    assert.equal(starts,1)
    assert.equal(cancels,controller.signal.aborted ? 1 : 0)
  }
})
