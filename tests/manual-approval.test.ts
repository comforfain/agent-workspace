import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentInfo } from '../shared/agents.ts'
import { loadComponent } from './render-component.ts'

const {AgentContext, ManualApproval, CompareStart, ManualReview, CreateTask} =
  await loadComponent<typeof import('./model-retry-components.ts')>('tests/model-retry-components.ts')
const agent: AgentInfo = {
  id:'codex', name:'Codex', installed:true, version:'fixture',
  defaultModel:{model:'one', reasoningEffort:'low'},
  models:['one','two'].map(model => ({model, efforts:['low','medium']})),
  capabilities:{readOnly:true, write:true, resume:true, streaming:true, cancellation:true, usage:true, interactiveApproval:false},
}
const chatModels = {
  A:{agentId:agent.id, model:'two', reasoningEffort:'medium'},
  B:{agentId:agent.id, model:'one', reasoningEffort:'low'},
}
const start = () => assert.fail('确认页展示和推荐模型都不能开始执行')
const project = {id: 'demo', name: '示例', path: 'D:\\测试目录'}
const context = {agents:[agent],defaultAgentId:agent.id,canStartSolo:true}

test('按简单需求推荐单人修改，写需求时看不到执行按钮', () => {
  const html=renderToStaticMarkup(createElement(AgentContext.Provider,{value:context},
    createElement(CreateTask,{project,onCreated:start,
      chat:{source:{projectId:'demo',path:project.path,draftKey:'draft',text:'只改一下首页标题',fromWorkspace:false},close:start}})))
  assert.match(html,/建议单人修改.*aria-pressed="true".*单人修改.*下一步，确认任务/s)
  assert.doesNotMatch(html,/确认并开始|仅保存任务|创建副本并选择模型/)
})

test('确认页先核对项目，准备完成后可以开始或只保存，忙碌时不能再提交', () => {
  const showReview=(options:Partial<Parameters<typeof ManualReview>[0]>) =>
    renderToStaticMarkup(createElement(AgentContext.Provider,{value:context},
      createElement(ManualReview,{
        project, mode:'pair', active:true, disabled:false, choice:'双人协作', error:'', preparation:'准备项目',
        payload:{title:'加筛选',goal:'保留添加功能',acceptance:'验证已有任务'},
        start,save:start,back:start,...options,
      })))
  const base={branch:'main',baseCommit:'a'.repeat(40)}
  const pending=showReview({})
  assert.doesNotMatch(showReview({disabled:true}), /<button[^>]*disabled=""[^>]*>返回修改需求/)
  assert.match(showReview({disabled:true, savingProject:true}), /<button[^>]*disabled=""[^>]*>返回修改需求/)
  assert.match(pending,/准备项目.*<button[^>]*disabled=""[^>]*>确认并开始双人协作.*disabled="">仅保存任务/)
  const ready=showReview({base})
  for (const [mode,scope] of [['solo','只改 A 的副本'],['pair','B 只复核'],['compare','各改一份']] as const) {
    const html=showReview({base,mode})
    assert.match(html,new RegExp('main.*aaaaaaa.*创建两份副本.*'+scope+'.*原项目不会自动改动'))
    assert.match(html,/仅保存时不建副本，不用 AI 额度/)
  }
  assert.doesNotMatch(ready,/<details open=""/)
  assert.match(showReview({base,fromDiscussion:true}),/<details open="">.*即将发送的内容.*保留添加功能.*验证已有任务/)
  assert.match(ready,/测试目录.*加筛选.*保留添加功能.*验证已有任务.*main.*创建两份副本.*调整模型.*确认并开始双人协作.*仅保存任务/)
  assert.doesNotMatch(ready,/<button[^>]*disabled=""[^>]*>(确认并开始双人协作|仅保存任务)/)
  assert.match(showReview({base,step:'preparing'}),/正在准备两份项目副本.*disabled=""[^>]*>正在启动.*disabled="">仅保存任务/)
  assert.match(showReview({base,active:false}),/hidden="".*disabled=""[^>]*>确认并开始双人协作/)
})
type Props = Parameters<typeof ManualApproval>[0]
function show(mode: Props['mode'], options: Partial<Props> = {}, canStartSolo = true) {
  return renderToStaticMarkup(createElement(AgentContext.Provider, {
    value: {agents:[agent], defaultAgentId:agent.id, canStartSolo},
  }, createElement(ManualApproval, {mode, chatModels, busy:false, disabled:false, start, ...options})))
}

test('核对时只出现所选分工的启动按钮，显示模型、额度和数据范围', () => {
  const solo = show('solo')
  assert.match(solo, /修改代码.*two · medium.*最多调用 AI 1 次.*确认并开始单人修改/)
  assert.doesNotMatch(solo, /检查问题，不改文件|制作第二版|确认并开始双人协作/)
  const pair = show('pair')
  assert.match(pair, /修改代码.*two · medium.*检查问题，不改文件.*one · low.*最多调用 AI 4 次.*确认并开始双人协作/)
  assert.match(pair,/通常 2 次.*A 修改.*B 复核.*最多再改一次.*本机检查不调用 AI/)
  assert.doesNotMatch(pair, /单人修改模型|制作第二版|type="checkbox"/)
  const compare = show('compare')
  assert.match(compare, /制作第一版.*two · medium.*制作第二版.*one · low.*type="checkbox" checked="".*最多调用 AI 4 次.*确认让两人各做一版/)
  assert.match(compare,/各做一版.*各修一次/)
  assert.doesNotMatch(compare, /单人修改模型|检查问题，不改文件/)
  const limited = show('compare',{repairChoice:{enabled:false,change:start}})
  assert.match(limited,/type="checkbox".*最多调用 AI 2 次.*只告诉你/)
  assert.doesNotMatch(limited,/checked=""|最多调用 AI 4 次/)
  for (const html of [solo, pair, compare]) {
    assert.equal(html.match(/<button type="button" class="primary"/g)?.length, 1)
    assert.match(html, /调整模型/)
    assert.match(html, /副本/)
    assert.match(html, /检查标准/)
    assert.match(html, /密码或密钥/)
    assert.doesNotMatch(html, /补充说明|type="submit"|<button[^>]*disabled=""[^>]*>确认/)
  }
})

test('忙碌、表单被锁定、所选模型失效时不能开始，单人修改还受服务能力限制', () => {
  for (const mode of ['solo','pair','compare'] as const) {
    assert.match(show(mode, {busy:true}), /<button[^>]*disabled=""[^>]*>正在启动/)
    assert.match(show(mode, {disabled:true}), /<button[^>]*disabled=""[^>]*>确认/)
    assert.match(show(mode, {chatModels:{A:{agentId:agent.id, model:'missing'}}}), /需要调整.*已不可用.*<button[^>]*disabled=""[^>]*>确认/)
  }
  assert.match(show('solo', {}, false), /<button[^>]*disabled=""[^>]*>确认并开始单人修改/)
  const blocked = {B:{agentId:agent.id, model:'missing'}}
  assert.doesNotMatch(show('solo',{chatModels:blocked}), /<button[^>]*disabled=""[^>]*>确认并开始单人修改/)
  assert.match(show('pair',{chatModels:blocked}), /<button[^>]*disabled=""[^>]*>确认并开始双人协作/)
})

test('任务保存的搭配与聊天偏好分开显示，恢复后失效的档位仍要重选', () => {
  for (const mode of ['solo','pair','compare'] as const) {
    const saved = {...chatModels, savedForTask:true}
    const html = show(mode,{chatModels:saved})
    assert.match(html, /two · medium/)
    if (mode !== 'solo') assert.match(html, /one · low/)
    assert.doesNotMatch(html,/沿用聊天里的设置/)
    const unavailable = {...saved, A:{...saved.A,reasoningEffort:'gone'}}
    assert.match(show(mode,{chatModels:unavailable}), /需要调整.*<button[^>]*disabled=""[^>]*>确认/)
  }
})

test('已有任务保留共同补充说明提示，隐藏对比面板时不显示操作', () => {
  const panel = (hidden: boolean) => renderToStaticMarkup(createElement(AgentContext.Provider, {
    value: {agents:[agent],defaultAgentId:agent.id},
  }, createElement(CompareStart, {hidden, busy:false, disabled:false, start})))
  assert.equal(panel(true), '')
  assert.match(panel(false), /最新一条给「A 和 B」的补充说明.*确认让两人各做一版/)
})
