import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {Candidate, Competition} from '../server/competition-store.ts'
import {loadComponent} from './render-component.ts'
import {methodAdvice} from '../web/method-advice.ts'
import {manualTask} from '../web/manual-task.ts'
import {goalChecks} from '../web/goal-checks.ts'

const {TaskBrief, PrepareCopies, MethodChoice, UnfinishedPlans, getUnfinishedPlans, StopExecution, rememberChatMode, readChatMode, readTaskSetup, taskMethod} =
  await loadComponent<typeof import('../web/task-flow.tsx')>('web/task-flow.tsx')
const {CandidateResult} = await loadComponent<typeof import('../web/candidates.tsx')>('web/candidates.tsx')
const stop = ():never => assert.fail('显示任务不能代替用户选择或确认')

test('对比时关闭自动修复，步骤和当前分工用量同时改为只制作两版', () => {
  const show = (compareRepair:boolean) => renderToStaticMarkup(createElement(MethodChoice,{
    draft:true, reviewing:true, compareRepair, mode:'compare', choose:stop, disabled:false, canStartSolo:true, advice:taskMethod('请各做一版'),
  }))
  assert.match(show(true),/含修复最多 4 次.*分别检查.*按需各修一次.*你对比选版/)
  const limited = show(false)
  assert.match(limited,/不自动修复，最多调用 AI 2 次.*分别检查.*你对比选版/)
  assert.doesNotMatch(limited,/含修复最多 4 次|按需各修一次/)
})

test('准备时显示需求摘要，开始后不重复正文，原文、要求和版本号仍可展开', () => {
  const task = {title:'任务筛选', goal:'保留 <清单> 原有功能', acceptance:'不要改动数据', baseCommit:'c'.repeat(40)}
  const render = (preparing:boolean) => renderToStaticMarkup(createElement(TaskBrief,{task,preparing}))
  assert.match(render(true), /任务筛选.*aria-expanded="false".*查看完整需求.*brief-excerpt.*保留 &lt;清单&gt;.*hidden=""[^]*不要改动数据/)
  const working = render(false)
  assert.doesNotMatch(working,/brief-excerpt|<清单>/)
  assert.ok(working.includes(task.baseCommit))
  assert.equal(working.match(/保留 &lt;清单&gt;/g)?.length,1)
})

test('重新打开已保存的任务，技术要求不挤占需求摘要或改变推荐', () => {
  const goal = '只改标题'
  for (const id of ['interactive','appearance']) {
    const {payload} = manualTask(goal,'','',[],id)
    const task = {...payload,baseCommit:'c'.repeat(40)}
    const html = renderToStaticMarkup(createElement(TaskBrief,{task,preparing:true}))
    assert.doesNotMatch(html,/brief-excerpt/)
    assert.match(html,/你的要求.*只改标题.*电脑网页预览.*查看附加要求.*preview\.html/)
    assert.equal(taskMethod(task.goal).mode,'solo')
    assert.deepEqual(goalChecks(task.goal),goalChecks(goal))
  }
})

test('自动标题只在整句重复时从摘要省略，长需求展开后可用键盘阅读全文', () => {
  function render(goal:string) {
    const task = {title:'任务筛选',goal,acceptance:'保留原有功能',baseCommit:'a'.repeat(40)}
    return renderToStaticMarkup(createElement(TaskBrief,{task,preparing:true}))
  }
  for (const separator of ['。','｜','\r\n']) {
    const goal = '任务筛选' + separator + '保留状态筛选'
    const html = render(goal)
    assert.match(html, /brief-excerpt">保留状态筛选<\/p>/)
    assert.ok(html.includes(goal))
  }
  assert.doesNotMatch(render('任务筛选。'), /brief-excerpt/)
  const long = render('任务筛选器不能清空' + '，请修复'.repeat(500))
  assert.match(long, /brief-excerpt">任务筛选器不能清空/)
  assert.match(long, /aria-controls="([^"]+)".*id="\1".*role="region" aria-label="完整需求" tabindex="0"/i)
})

test('副本准备需要明确确认，失联不可重试，等待中不重复提供按钮', () => {
  function render(status:Parameters<typeof PrepareCopies>[0]['status'], busy=false, disabled=false) {
    return renderToStaticMarkup(createElement(PrepareCopies,{status,busy,disabled,approve:stop}))
  }
  assert.match(render('awaiting_approval'),/不会改原文件.*不用 AI 额度.*等你确认.*type="button".*创建副本并选择模型/)
  assert.match(render('awaiting_approval'),/<div id="([^"]+)".*在本机建两份副本.*单人修改只用一份.*aria-describedby="\1"/)
  assert.match(render('blocked', false, true),/上次没能.*disabled=""[^>]*>重新准备副本/)
  assert.match(render('interrupted'),/重新准备副本/)
  for (const html of [render('preparing'),render('awaiting_approval',true)]) {
    assert.match(html,/正在准备两份/)
    assert.doesNotMatch(html,/<button/)
  }
})

test('建议有理由、三种方式有用量，改选时保留建议且不提交表单', () => {
  const advice = methodAdvice('帮我重新设计任务管理页面，增加筛选功能，保留原有业务逻辑。')
  for (const mode of ['solo','pair','compare'] as const) {
    const html = renderToStaticMarkup(createElement(MethodChoice,{mode,choose:stop,disabled:true,advice,canStartSolo:true}))
    if (mode === advice.mode) assert.ok(html.includes(advice.reason))
    else assert.match(html,/会按你的选择继续/)
    assert.match(html,/<p id="([^"]+)".*role="group" aria-label="选择协作方式" aria-describedby="\1"/)
    assert.equal(html.match(/class="method-cost"/g)?.length,3)
    assert.match(html,/建议双人协作.*单人修改.*1 次.*双人协作.*A 负责修改，B 检查问题.*4 次.*并行竞技.*两人各做一版.*2 次，含修复最多 4 次/)
    assert.equal(html.match(/type="button" disabled=""/g)?.length,3)
    const selected = html.match(/<button[^>]*aria-pressed="true".*?<\/button>/g)
    assert.equal(selected?.length,1)
    assert.ok(selected?.[0].includes({solo:'单人修改',pair:'双人协作',compare:'两人各做一版'}[mode]))
  }
  const old = renderToStaticMarkup(createElement(MethodChoice,{mode:'solo',choose:stop,disabled:false,
    advice:methodAdvice('修改标题'),canStartSolo:false}))
  assert.match(old,/建议单人修改.*disabled="" aria-pressed="true".*当前还不能单人修改/)
  assert.equal(old.match(/disabled=""/g)?.length,1)
  const changed = renderToStaticMarkup(createElement(MethodChoice,{mode:'pair',choose:stop,disabled:false,
    advice:methodAdvice('只让助手 A 改标题'),canStartSolo:false}))
  assert.match(changed,/已选双人协作.*建议单人修改.*会按你的选择继续/)
  assert.doesNotMatch(changed,/只安排一位助手修改/)
})

test('空白草稿即可选分工，输入后展示建议，不替换手动选择或触发表单提交', () => {
  const render = (goal:string) => renderToStaticMarkup(createElement(MethodChoice,{
    mode:'compare', draft:true, choose:stop, disabled:false, advice:taskMethod(goal), canStartSolo:true,
  }))
  const empty = render('  ')
  assert.match(empty,/已选并行竞技.*填写需求后/)
  assert.doesNotMatch(empty,/建议双人协作|调用模型|type="submit"/)
  assert.match(render('修改首页标题'),/已选并行竞技.*建议单人修改/)
  assert.match(render('新增筛选'),/已选并行竞技.*建议双人协作/)
  assert.match(render('只安排一个助手'),/已选并行竞技.*建议单人修改.*会按你的选择继续/)
  assert.doesNotMatch(render('只安排一个助手'),/只安排一位助手修改/)
  for (const html of [empty, render('修改首页标题'), render('新增筛选')]) {
    assert.equal(html.match(/type="button"/g)?.length,3)
    assert.doesNotMatch(html,/disabled=""/)
    const selected = html.match(/<button[^>]*aria-pressed="true".*?<\/button>/g)
    assert.equal(selected?.length,1)
    assert.match(selected![0],/并行竞技.*两人各做一版/)
  }
})

test('手动和聊天指定的分工按任务保存，刷新和准备副本后优先于文字建议，确认前仍可改选', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')
  const saved = new Map<string,string>()
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:(key:string) => saved.get(key) ?? null,
    setItem:(key:string, value:string) => saved.set(key,value),
  }})
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'sessionStorage',previous)
    else Reflect.deleteProperty(globalThis,'sessionStorage')
  })
  const first = {projectId:'p',id:'first'}
  const second = {projectId:'p',id:'second'}
  rememberChatMode(first,'compare',false)
  rememberChatMode(second,'pair')
  const third = {projectId:'p',id:'solo'}
  rememberChatMode(third,'solo')
  assert.equal(saved.size,3)
  assert.deepEqual(readTaskSetup(first), {mode:'compare',compareRepair:false})
  assert.deepEqual(readTaskSetup(second), {mode:'pair',compareRepair:true})
  assert.equal(readTaskSetup({...first,projectId:'another'}),undefined)
  const task = {projectId:'p',id:'with-models'}
  const models = {A:{agentId:'codex',model:'sol',reasoningEffort:'medium'},B:{agentId:'codex'}}
  rememberChatMode(task,'pair',false,models)
  assert.deepEqual(readTaskSetup(task)?.saved,{mode:'pair',models})
  rememberChatMode(task,'compare',true)
  assert.deepEqual(readTaskSetup(task),{mode:'compare',compareRepair:true,saved:{mode:'pair',models}})
  assert.equal(readTaskSetup({...task,projectId:'other'}),undefined)
  assert.equal(readTaskSetup(second)?.saved,undefined)
  rememberChatMode(first,'solo',false)
  assert.deepEqual(readTaskSetup(first), {mode:'solo',compareRepair:false})
  rememberChatMode(first,'compare',false)
  assert.equal(readChatMode({...first,projectId:'another'}), undefined)
  assert.equal(readChatMode({...first,id:'third'}), undefined)
  const preset = readChatMode(first)
  assert.equal(preset,'compare')
  assert.equal(taskMethod('各做一版',readChatMode(second)).mode,'pair')
  assert.equal(readChatMode(third),'solo')
  assert.equal(taskMethod('各做一版',readChatMode(third)).mode,'solo')
  const solo = renderToStaticMarkup(createElement(PrepareCopies,{
    status:'awaiting_approval', disabled:false, busy:false, approve:stop, preset:readChatMode(third),
  }))
  assert.match(solo,/已选单人修改.*两份副本.*只用一份/)
  assert.doesNotMatch(solo,/聊天/)
  const before = renderToStaticMarkup(createElement(PrepareCopies,{
    status:'awaiting_approval', disabled:false, busy:false, approve:stop, preset,
  }))
  assert.match(before,/已选并行竞技.*等你确认才会开始.*创建副本并选择模型/)
  const goal = '改一下标题'
  assert.deepEqual(taskMethod(goal),methodAdvice(goal))
  const advice = taskMethod(goal,preset)
  assert.equal(advice.mode,'compare')
  const render = (mode: Parameters<typeof MethodChoice>[0]['mode']) => renderToStaticMarkup(createElement(MethodChoice,{
    mode,choose:stop,disabled:false,advice,canStartSolo:true,
  }))
  const initial = render(advice.mode)
  assert.match(initial,/已选并行竞技.*确认前可以改选.*aria-pressed="true".*两人各做一版/)
  assert.doesNotMatch(initial,/聊天|建议单人修改|disabled=""/)
  const edited = render('pair')
  assert.match(edited,/已选双人协作.*已改选.*aria-pressed="true".*双人协作/)
  assert.doesNotMatch(edited,/已选并行竞技|沿用聊天里的分工/)
  for (const key of saved.keys()) saved.set(key,'unknown')
  assert.equal(readChatMode(first),undefined)
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get(){throw new Error('禁用存储')}})
  const temp = {projectId:'blocked',id:'draft'}
  rememberChatMode(temp,'pair',false)
  assert.deepEqual(readTaskSetup(temp),{mode:'pair',compareRepair:false})
  assert.equal(readChatMode(temp),'pair')
  rememberChatMode(temp,'solo')
  assert.equal(readChatMode(temp),'solo')
  assert.equal(readChatMode(second),undefined)
})

const now = '2026-12-12T09:00:00Z'
function candidate(slot:string, status:'succeeded'|'failed'|'interrupted'|'cancelled', error:string|null=null):Candidate {
  return {slot,id:'candidate-'+slot,kind:'implementation',path:slot,branch:slot,
    executions:[{status,error,slot,id:'run-'+slot,startedAt:now,finishedAt:now,model:'example',reasoningEffort:null,
      commands:[],summary:'',files:[{path:'index.html',status:'modified',patch:''}],usage:null,nativeSessionId:null}]}
}
function record(candidates:Candidate[]):Competition {
  return {id:'record',taskId:'task',candidates,status:'partial',lanes:[],model:null,
    startedAt:now,finishedAt:now,reasoningEffort:null,handoffRevision:null}
}
function render(candidates:Candidate[], taskId='task') {
  const plans = getUnfinishedPlans(taskId,record(candidates))
  return plans ? renderToStaticMarkup(createElement(UnfinishedPlans,plans)) : ''
}

test('有预览也提示失败原因，不把留下来的文件说成通过验收或已经采用', () => {
  const a = candidate('A','succeeded')
  const b = candidate('B','failed','执行超时')
  assert.match(render([a,b]),/方案 A 已完成.*记录了 1 个文件的改动.*方案 B 没做完.*已超时.*查看方案 B 的原因/)
  assert.doesNotMatch(render([a,b]),/已采用|通过验收|可以预览/)
  assert.equal(render([a,b],'another'),'')
  a.executions[0].files = []
  assert.doesNotMatch(render([a,b]),/方案 A 已完成|已保留/)
})

test('预览未返回时保留改动入口，不提前断定能否续跑。确认不能续跑后说明查看和重新执行的区别',()=>{
  const a = candidate('A','succeeded'), b = candidate('B','failed','执行超时')
  b.executions[0].files = []
  const render = (awaitingPreview:boolean) => renderToStaticMarkup(createElement(UnfinishedPlans,{
    ...getUnfinishedPlans('task',record([a,b]))!,awaitingPreview,onInspect:()=>assert.fail(),
  }))
  assert.match(render(true),/方案 A 已完成.*查看文件改动/)
  assert.doesNotMatch(render(true),/不能从中断处继续|确认复查并继续|新建任务/)
  assert.match(render(false),/不能从中断处继续.*重新.*额度.*查看文件改动/)
  a.executions[0].files = []
  assert.match(render(false),/查看执行记录/)
  assert.doesNotMatch(render(false),/查看文件改动/)
})

test('不重复使用旧失败记录，也不把中断或主动停止报作模型失败', () => {
  const a = candidate('A','failed','第一轮失败')
  a.executions.push({...candidate('A','succeeded').executions[0],id:'retry'})
  assert.equal(render([a,candidate('B','succeeded')]),'')
  assert.match(render([a,candidate('B','interrupted')]),/中途停了/)
  assert.match(render([a,candidate('B','cancelled')]),/方案 B 已停止/)
  const denied = candidate('B','failed',"The 'example' model is not supported when using Codex with a ChatGPT account.")
  assert.match(render([a,denied]),/账号用不了 example.*<details>/)
})

test('没有网页时也能先说明失败和保留的改动，原始错误只在折叠里出现一次', () => {
  const a = candidate('A','failed','服务错误 <原文>')
  a.executions[0].files[0].path = 'task-count.mjs'
  const b = candidate('B','cancelled')
  b.executions[0].files = []
  const plans = getUnfinishedPlans('task',{...record([a,b]),status:'failed'})
  assert.ok(plans)
  const message = renderToStaticMarkup(createElement(UnfinishedPlans,plans))
  assert.match(message,/方案 A 没做完.*记录了 1 个文件的改动.*<details>.*服务错误 &lt;原文&gt;.*方案 B 已停止.*没有记录到文件改动/)
  assert.doesNotMatch(message,/已经采用|通过验收|先看已完成的部分/)
  const card = (errorReported:boolean) => renderToStaticMarkup(createElement(CandidateResult,{candidate:a,errorReported}))
  assert.doesNotMatch(card(true),/服务错误/)
  assert.match(card(false),/<details[^>]*><summary>查看失败原因<\/summary>.*服务错误 &lt;原文&gt;/)
})

test('另一版仍在运行和执行记录未写完时，不提前把整轮当作失败', () => {
  const a = candidate('A','failed','执行超时')
  const b = candidate('B','succeeded')
  const current = record([a,b])
  assert.equal(getUnfinishedPlans('task',{...current,status:'running',finishedAt:null}),undefined)
  a.executions[0].finishedAt = null
  assert.equal(getUnfinishedPlans('task',current),undefined)
})

test('启动回执未返回时，按钮保持禁用但不误报正在停止', () => {
  for (const label of ['停止两位助手','停止融合 C']) {
    const renderButton = (cancelling:boolean) => renderToStaticMarkup(createElement(StopExecution,
      {label,disabled:true,cancelling,stop}))
    assert.match(renderButton(false),new RegExp('disabled="">'+label))
    assert.match(renderButton(true),/disabled="">正在停止…/)
  }
})
