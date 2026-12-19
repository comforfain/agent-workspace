import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {RunEvent} from '../web/api.ts'
import {loadComponent} from './render-component.ts'
import {needsProjectChoice} from '../web/chat-intent.ts'
import {chatSource, composerAction, linkedTask, messageBody, sourceKey, type ChatMode} from '../web/chat-task.ts'

const {AutoHint, ChatModePicker, ContinueInProject, ProjectChoice, Shortcuts, Welcome} =
  await loadComponent<typeof import('../web/chat-start.tsx')>('web/chat-start.tsx')
const session = {id: 'current', projectId: 'project'}
const project = {id:'project',name:'样例',path:'D:/demo'}
const event = (id: number, kind: RunEvent['kind'], text: string, sessionId = session.id): RunEvent =>
  ({id, kind, text, sessionId, runId: 'run', createdAt: ''})
const history = [
  event(1, 'user', '最早的问题'), event(2, 'user', '在任务列表增加筛选'),
  event(3, 'assistant', '当前会话只读'), event(4, 'tool', '敏感的工具输出'), event(5, 'user', '另一段对话', 'other'),
]
const unused = () => assert.fail('仅展示入口不得启动任何操作')

test('五个模式按钮只切换分工，明确说明讨论范围、费用和任务确认步骤', () => {
  const render = (mode: ChatMode, inCopy = false, disabled = false) => renderToStaticMarkup(
    createElement(ChatModePicker,{mode,disabled,inCopy,select:unused,owner:'B'}))
  for (const mode of ['solo','discussion','auto','pair','compare'] as const) {
    const html = render(mode)
    assert.match(html, /单人对话.*双人讨论.*自动协作.*双人协作.*并行竞技/)
    assert.equal(html.match(/type="button"/g)?.length, 5)
    assert.equal(html.match(/aria-pressed="true"/g)?.length, 1)
    assert.doesNotMatch(html,/submit/)
  }
  assert.match(render('discussion'), /B 会看到你的问题和 A 本轮的回答.*只有 B.*最多调用 2 次.*不改文件/)
  assert.match(render('pair'), /A 修改，B 检查.*确认开始后才会调用/)
  assert.match(render('compare'), /各用一份副本.*确认开始后才会调用/)
  assert.equal(render('solo',true).match(/disabled=""/g)?.length,1)
  assert.equal(render('solo',false,true).match(/disabled=""/g)?.length,5)
  assert.match(render('auto'),/在本机安排分工，不用 AI 额度.*确认开始后才会调用助手/)
})

test('自动协作只认这次输入，给出本地建议，不复用其他模式的任务', () => {
  const text = '在任务列表增加筛选'
  assert.equal(chatSource(project,'current',' ',session,history,'auto'),undefined)
  const auto = chatSource(project,'current',text,session,history,'auto')!
  const pair = chatSource(project,'current',text,session,history,'pair')!
  assert.equal(auto.text,text)
  assert.equal(linkedTask(auto,{source:pair,taskId:'other'}),undefined)
  const hint = (goal:string, linked=false) => renderToStaticMarkup(createElement(AutoHint,{goal,linked,canStartSolo:false}))
  assert.match(hint(text), /建议双人协作/)
  assert.match(hint('改一下首页标题'), /建议单人修改.*不支持单人修改/)
  assert.match(hint('请两人各做一版给我对比'), /建议并行竞技/)
  assert.match(hint(text,true), /打开已有任务，不会重复启动/)
})

test('同一段修改需求选讨论只发问，协作或竞技只能先核对，单聊仍保留原来的修改提示', () => {
  const text = '帮我修复登录报错'
  const A = {agentId:'codex',model:'alpha',reasoningEffort:'high'}
  const B = {agentId:'codex',model:'beta',reasoningEffort:'medium'}
  assert.equal(composerAction(text,false,true,false,false,'solo'),'prepare')
  assert.equal(composerAction(text,false,true,false,false,'discussion'),'send')
  assert.deepEqual(messageBody('discussion',text,'B',{A,B},'codex'),{text,discussion:{A,B}})
  assert.deepEqual(messageBody('discussion',text,'A',{A},'codex'),{text,discussion:{A,B:{agentId:'codex'}}})
  assert.deepEqual(messageBody('solo',text,'B',{A,B},'codex'),{text,assignment:B})
  for (const mode of ['auto','pair','compare'] as const) {
    assert.equal(composerAction('我想换个颜色',false,false,false,false,mode),'prepare')
    assert.equal(composerAction(text,true,true,false,false,mode),'resume')
    assert.equal(messageBody(mode,text,'A',{A,B},'codex'),undefined)
  }
  for (const mode of ['discussion','auto','pair','compare'] as const) {
    assert.equal(composerAction(' ',false,true,false,false,mode),'none')
    assert.equal(composerAction(text,false,true,true,false,mode),'none')
    assert.equal(composerAction(text,false,true,false,true,mode),'none')
  }
  assert.equal(composerAction(text,false,false,false,false,'discussion'),'none')
})

test('同一条需求改选并行竞技后不回到之前的双人协作任务，也不串用核对草稿', () => {
  const pair = chatSource(project,'current','',session,history,'pair')!
  const compare = chatSource(project,'current','',session,history,'compare')!
  const link = {source:pair,taskId:'prev'}
  assert.equal(pair.text,compare.text)
  assert.equal(linkedTask(pair, link),'prev')
  assert.equal(linkedTask(compare, link),undefined)
  assert.notEqual(sourceKey(pair),sourceKey(compare))
})

test('修改项目优先带入原草稿，没有草稿时只取当前会话最新用户需求', () => {
  const draft = '  保留格式\n  新需求'
  assert.equal(chatSource(project,'current',draft,session,history)?.text, draft)
  const last = chatSource(project,'current','  \n ',session,history)
  assert.equal(last?.text, '在任务列表增加筛选')
  assert.equal(last?.messageId, 2)
  assert.equal(chatSource(project,'current','',session,[event(1, 'assistant', '不带入')]), undefined)
  assert.equal(chatSource(project,'A',draft,undefined,history)?.text, draft)
  assert.equal(chatSource(project,'current','',session,[...history,event(6,'user','怎么运行？')]),undefined)
})

test('新会话或切换项目加载历史期间不复制上个会话的需求', () => {
  assert.equal(chatSource(project,'A','',undefined,history), undefined)
  assert.equal(chatSource({...project,id:'different'},'current','上个草稿',session,history),undefined)
  assert.equal(chatSource(undefined,'current','上个草稿',session,history),undefined)
  assert.equal(chatSource(project,'fresh','',{...session,id:'fresh'},history),undefined)
})

test('欢迎页同时保留制作网页和修改项目，所有快捷操作都在表单提交之外', () => {
  assert.match(renderToStaticMarkup(createElement(Welcome)), /直接提问不会改文件.*修改项目/)
  for (const disabled of [false, true]) {
    const html = renderToStaticMarkup(createElement(Shortcuts,
      {disabled, hasDraft: true, fill: unused, openTasks: unused, editProject: unused}))
    assert.match(html, /梳理项目结构.*阅读需求文档.*修改项目.*带入草稿做网页/)
    const buttons = html.match(/<button\b[^>]+>/g) ?? []
    assert.equal(buttons.length, 4)
    for (const button of buttons) {
      assert.match(button, /type="button"/)
      assert.equal(button.includes('disabled'), disabled)
    }
  }
})

test('已有会话说明需求来源和只读范围，任务工作区会话明确从原项目新建', () => {
  const render = (hasDraft: boolean, hasRequest: boolean, fromWorkspace = false) =>
    renderToStaticMarkup(createElement(ContinueInProject, {
      disabled: false, editProject: unused, hasDraft, hasRequest, fromWorkspace,
    }))
  assert.match(render(false, true), /聊天不会改文件.*上条需求.*type="button".*修改项目/)
  assert.match(render(true, true), /带入当前草稿/)
  assert.doesNotMatch(render(false, false), /带入|submit/)
  assert.match(render(false, true, true), /从原项目新建任务/)
})

test('明确要求开发、改版、修复时先选择项目修改或只读讨论', () => {
  for (const text of [
    '帮我重新设计任务管理页面，增加筛选功能，保留原有业务逻辑。',
    '帮我修复登录报错', '请帮我给任务页面增加筛选', '把 TaskList.tsx 改成卡片式列表',
    '麻烦你重构这个模块', '在首页加一个搜索按钮', '修改这个项目的代码', '我想改以前的程序',
  ]) assert.equal(needsProjectChoice(text), true, text)
})

test('咨询、只读指示、方案和普通聊天继续原来的发送流程', () => {
  for (const text of [
    '', '你好', '梳理项目结构', '怎么修复登录报错？', '修改项目要怎么做', '帮我分析登录报错',
    '帮我修复登录报错可以吗', '帮我修复登录报错，只读，不要动手。',
    '重新设计任务管理页面的思路', '给我修改登录功能的建议', '先讨论怎么实现',
    '修复登录报错，先不要改任何代码', '帮我写一份读书笔记', '帮我修改这段话',
    '增加筛选功能，先给方案', '分析下面的日志\n帮我修复登录报错', '修改代码需要多久', '修改项目有什么风险',
  ]) assert.equal(needsProjectChoice(text), false, text)
})

test('修改提示随输入出现，不夺焦点或隐式提交，无模型时仅允许准备任务', () => {
  const render = (canDiscuss:boolean, linked=false) => renderToStaticMarkup(createElement(ProjectChoice, {
    editProject:unused, discuss:unused, fromWorkspace:true, name:'样例 <项目>', canDiscuss, linked,
  }))
  const html = render(true)
  assert.match(html,/准备修改原项目「样例 &lt;项目&gt;」.*确认后才会动手.*使用账号额度.*只提问.*修改项目/)
  assert.equal(html.match(/<button type="button"/g)?.length,2)
  assert.doesNotMatch(html,/type="submit"|autofocus|tabindex/i)
  assert.doesNotMatch(render(false),/只提问|发送/)
  assert.match(render(false),/修改项目/)
  assert.match(render(true,true),/已经建好任务.*回到刚建的任务/)
})

test('明确修改请求和已建任务不走消息发送，普通提问、忙碌和正在运行各走原逻辑', () => {
  const goal = '帮我修改这个程序'
  for (const online of [true,false]) {
    assert.equal(composerAction(goal,false,online,false,false),'prepare')
    assert.equal(composerAction(goal,true,online,false,false),'resume')
    assert.equal(composerAction(goal,false,online,true,false),'none')
    assert.equal(composerAction(goal,false,online,false,true),'none')
    assert.equal(composerAction('   ',false,online,false,false),'none')
    assert.equal(composerAction('怎么运行？',false,online,false,false),online?'send':'none')
  }
})

test('回到任务仅匹配同一项目、聊天、原文和消息来源，不串到另一个助手或项目副本', () => {
  const source = chatSource(project,'A','重构登录功能',undefined,[])!
  const link = {source, taskId:'task-1'}
  assert.equal(linkedTask({...source},link),'task-1')
  assert.equal(linkedTask({...source,text:'重构首页'},link),undefined)
  assert.equal(linkedTask(source,undefined),undefined)
  for (const change of [{draftKey:'B'},{projectId:'another'},{path:'other'},{fromWorkspace:true},{messageId:1}]) {
    assert.notEqual(sourceKey({...source,...change}),sourceKey(source))
    assert.equal(linkedTask({...source,...change},link),undefined)
  }
})
