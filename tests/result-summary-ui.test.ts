import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {ResultSummary} from '../shared/result-summary.ts'
import type {ResultOption} from '../web/result-review.tsx'
import type {CompareInput} from '../web/result-comparison.ts'
import {loadComponent} from './render-component.ts'

const {SummaryReport,askForSummary,TaskSummary,summaryWarnings} =
  await loadComponent<typeof import('../web/result-summary.tsx')>('web/result-summary.tsx')
const taskId = 'task'
const choices:ResultOption[] = ['A','B'].map(slot=>({slot,target:{
  taskId,candidateId:'candidate-'+slot,mode:'competition',executionId:'run-'+slot,snapshotHash:'hash-'+slot,
}}))
const input:CompareInput[] = choices.map(({slot,target})=>({slot,hash:target.snapshotHash}))
const answer:ResultSummary = {
  targets:choices.map(c=>c.target),model:'test-model',choice:'B',reason:'B 同时保留了排序。',
  items:[
    {slot:'A',change:'可以筛选任务。',risk:'筛选后顺序可能改变。',tryIt:'先按时间排序，再切换筛选。'},
    {slot:'B',change:'保留了排序。',risk:'空列表时要看看提示。',tryIt:'清空筛选后查看原来的顺序。'},
  ],
}
const signal = new AbortController().signal
test('只发送本轮确认的完整版本标识，模型、文字与路径不由网页夹带',async()=>{
  let calls=0
  const options = choices.map(c=>({...c,target:{...c.target,prompt:'private',path:'private'}}))
  const result = await askForSummary(taskId,options,signal,async(path,body,s)=>{
    calls++
    assert.equal(path,'/tasks/task/result-summary')
    assert.equal(s,signal)
    assert.deepEqual(body,{targets:answer.targets,confirm:true})
    return answer
  })
  assert.equal(calls,1)
  assert.equal(result,answer)
})

test('串任务、缺少输入、重复方案和取消后不发请求；取消后到达的结果不显示',async()=>{
  const never = async()=>assert.fail('不能发请求')
  for(const items of [[],[choices[1],choices[1]],[{...choices[0],slot:'C'}],
    [{...choices[0],target:{...choices[0].target,taskId:'other'}}]]) {
    await assert.rejects(askForSummary(taskId,items,signal,never),/对不上/)
  }
  const controller = new AbortController()
  await assert.rejects(askForSummary(taskId,choices,controller.signal,async()=>{
    controller.abort()
    return answer
  }),{name:'AbortError'})
  await assert.rejects(askForSummary(taskId,choices,controller.signal,never),{name:'AbortError'})
})

test('旧执行、错误快照、调换顺序、内容不完整和单版擅自选版一律拒绝',async()=>{
  for(const bad of [
    {...answer,targets:answer.targets.slice().reverse()},
    {...answer,targets:[{...answer.targets[0],executionId:'old'},answer.targets[1]]},
    {...answer,targets:[answer.targets[0],{...answer.targets[1],snapshotHash:'old'}]},
    {...answer,items:answer.items.slice().reverse()},
    {...answer,items:[answer.items[0],{...answer.items[1],risk:' '}]},
    {...answer,items:answer.items.slice(0,1)},
  ]) await assert.rejects(askForSummary(taskId,choices,signal,async()=>bad),/对不上/)
  await assert.rejects(askForSummary(taskId,[choices[1]],signal,async()=>({
    ...answer,items:[answer.items[1]],targets:[answer.targets[1]],
  })),/对不上/)
})

function show(value:ResultSummary=answer,inputs=input,warning=false,selected?:string) {
  return renderToStaticMarkup(createElement(SummaryReport,{answer:value,inputs,warning,selected}))
}
test('总结分开说明变化、风险和试用步骤，AI 意见没有选择或修改项目的权限',()=>{
  const html=show()
  assert.match(html,/从代码看，AI 更看好方案 B.*方案 A.*改了什么.*要留意.*这样试试.*方案 B.*保留了排序.*清空筛选.*没运行程序/s)
  assert.doesNotMatch(html,/<button|<form|已采用|验收通过/)
  assert.match(show({...answer,choice:null,reason:'<b>难以判断</b>'}),/没有选出更好的一版.*&lt;b&gt;/)
  const single=show({...answer,choice:null,targets:answer.targets.slice(0,1),items:answer.items.slice(0,1),reason:'只有一版。'},[])
  assert.match(single,/AI 总结 · 方案 A/)
  assert.doesNotMatch(single,/方案 B|更好的一版/)
})
test('验收与代码偏好冲突时保留改动和风险说明，隐藏冲突的推荐与理由',()=>{
  for(const html of [show(answer,[input[0],{...input[1],error:'验收失败'}]),show(answer,input,true,'B')]) {
    assert.match(html,/暂不推荐.*清空筛选/)
    assert.doesNotMatch(html,/更看好方案 B|B 同时保留了排序/)
  }
})
test('问题跟随试用的版本，切到另一版也不会再推荐有问题的方案',()=>{
  const inputs:CompareInput[] = [input[0],{...input[1],trial:'issue'}]
  const html=renderToStaticMarkup(createElement(SummaryReport,{
    answer,inputs,warning:false,selected:'A',onFeedback:()=>assert.fail('展示时不得代选'),
  }))
  assert.match(html,/先看看你试出的问题.*记录 A 的试用结果.*记录 B 的试用结果/)
  assert.doesNotMatch(html,/更看好方案 B|B 同时保留了排序|检查没通过/)
  assert.match(show(answer,[{...input[0],trial:'issue'},input[1]],true,'A'),/更看好方案 B/)
})
test('旧后台、离线或没有助手目录时不提供总结入口',()=>{
  assert.equal(renderToStaticMarkup(createElement(TaskSummary,{
    taskId,choices,inputs:input,warning:false,reviewed:false,disabled:false,unavailable:false,
    onBusy:()=>assert.fail('显示卡片不应启动请求'),
  })),'')
})
test('网页实际操作失败或已有评审意见相反时，不单独突出这次代码偏好',()=>{
  const view = (issueSlots:string[],visual:string,mismatch=false) => renderToStaticMarkup(createElement(SummaryReport,{
    answer,inputs:input,warning:false,previewEvidence:{issueSlots,mismatch,visual},
  }))
  assert.match(view(['B'],'B'),/方案 B 的网页试用还有问题，暂不推荐/)
  assert.doesNotMatch(view(['A','B'],'A'),/更看好方案 B|B 同时保留了排序/)
  assert.match(view([],'A'),/评审意见不同.*只读代码，倾向方案 B/)
  assert.doesNotMatch(view(['A'],'A'),/更看好方案 B/)
  assert.match(view(['A'],'B'),/AI 更看好方案 B/)
  assert.match(view([],'B'),/AI 更看好方案 B/)
  const wrong = view([],'B',true)
  assert.match(wrong,/网页检查记录和当前版本对不上.*清空筛选/)
  assert.doesNotMatch(wrong,/更看好方案 B|B 同时保留了排序|方案 B 的网页试用还有问题/)
})

test('单版不会有选版意见，有告警时仍优先核对实际问题，保留改动、风险和试用步骤',()=>{
  for(const i of [0,1]) {
    const item = answer.items[i]
    const single = {...answer,choice:null,reason:'整体设计比较稳妥。',targets:[answer.targets[i]],items:[item]}
    const view = (warning:boolean,issueSlots:string[]=[]) => renderToStaticMarkup(createElement(SummaryReport,{
      answer:single,inputs:[],warning,selected:item.slot,previewEvidence:{issueSlots,mismatch:false},
    }))
    const caution = view(true)
    assert.match(caution,/请先核对方案 [AB].*改了什么.*要留意.*这样试试/)
    assert.doesNotMatch(caution,/整体设计比较稳妥|更看好|两版|检查没通过/)
    assert.match(view(false,[item.slot]),/网页试用还有问题/)
    assert.doesNotMatch(view(false,[item.slot]),/整体设计比较稳妥/)
    assert.match(view(false,[answer.items[1-i].slot]),/整体设计比较稳妥/)
  }
})

test('切换方案保留已知补测告警，重新核实前不放出推荐，另一版无关的风险不拦截',()=>{
  const evidence = {inputs:input,selected:'B',warning:true,unavailable:false}
  const warning = summaryWarnings([],evidence)
  assert.deepEqual(summaryWarnings(warning,{...evidence,inputs:[input[0],{...input[1],trial:'issue'}]}),['B'])
  const switched = summaryWarnings(warning,{...evidence,selected:'A',warning:false})
  const view = (warnings:string[],selected='A') => renderToStaticMarkup(createElement(SummaryReport,{
    answer,inputs:input,warning:false,selected,warnings,
  }))
  assert.match(view(switched),/暂不推荐.*方案 B.*清空筛选/)
  assert.doesNotMatch(view(switched),/更看好方案 B|B 同时保留了排序/)
  const loading = summaryWarnings(switched,{...evidence,warning:false,unavailable:true})
  assert.doesNotMatch(view(loading),/更看好方案 B/)
  assert.match(view(loading,'B'),/更看好方案 B/)
  const cleared = summaryWarnings(loading,{...evidence,warning:false})
  assert.match(view(cleared),/更看好方案 B/)
  assert.match(view(summaryWarnings(cleared,{...evidence,selected:'A'})),/更看好方案 B/)
})

test('对比中已有的失败与试用问题跟随最新记录，不残留旧告警',()=>{
  for (const patch of [{trial:'issue' as const},{error:'验收未完成'},{assistantIssue:true},{preview:'issue' as const}]) {
    const inputs = [input[0],{...input[1],...patch}]
    assert.deepEqual(summaryWarnings([],{inputs,selected:'B',warning:true,unavailable:false}),[])
    assert.doesNotMatch(show(answer,inputs,false,'A'),/更看好方案 B/)
  }
})
