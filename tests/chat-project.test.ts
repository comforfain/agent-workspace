import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {RunEvent} from '../web/api.ts'
import {loadComponent} from './render-component.ts'

const {ContinueInProject, ProjectChoice, Shortcuts, Welcome, needsProjectChoice, projectRequest} =
  await loadComponent<typeof import('../web/chat-start.tsx')>('web/chat-start.tsx')
const session = {id: 'current', projectId: 'project'}
const event = (id: number, kind: RunEvent['kind'], text: string, sessionId = session.id): RunEvent =>
  ({id, kind, text, sessionId, runId: 'run', createdAt: ''})
const history = [
  event(1, 'user', '最早的问题'), event(2, 'user', '在任务列表增加筛选'),
  event(3, 'assistant', '当前会话只读'), event(4, 'tool', '敏感的工具输出'), event(5, 'user', '另一段对话', 'other'),
]
const unused = () => assert.fail('仅展示入口不得启动任何操作')

test('修改项目优先带入原草稿，没有草稿时只取当前会话最新用户需求', () => {
  const draft = '  保留格式\n  新需求'
  assert.equal(projectRequest(draft, 'project', session, history), draft)
  assert.equal(projectRequest('  \n ', 'project', session, history), '在任务列表增加筛选')
  assert.equal(projectRequest('', 'project', session, [event(1, 'assistant', '不带入')]), '')
  assert.equal(projectRequest(draft, 'project', undefined, history), draft)
})

test('新会话或切换项目加载历史期间不复制上个会话的需求', () => {
  assert.equal(projectRequest('', 'project', undefined, history), '')
  assert.equal(projectRequest('上个草稿', 'different', session, history), '')
  assert.equal(projectRequest('上个草稿', undefined, session, history), '')
  assert.equal(projectRequest('', 'project', {...session, id: 'fresh'}, history), '')
})

test('欢迎页同时保留制作网页和修改项目，所有快捷操作都在表单提交之外', () => {
  assert.match(renderToStaticMarkup(createElement(Welcome)), /直接提问不会改文件.*修改项目/)
  assert.match(renderToStaticMarkup(createElement(Welcome, {needsProject:true})),
    /先添加一个项目.*本地项目.*粘贴文件夹路径.*已有程序.*空文件夹/)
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

test('本地用途提示有独立键盘焦点，三个选择均不隐式提交', () => {
  const html = renderToStaticMarkup(createElement(ProjectChoice, {
    editProject: unused, discuss: unused, cancel: unused, fromWorkspace: false,
  }))
  assert.match(html, /tabindex="-1".*role="group"/i)
  assert.match(html, /消息还没发送.*确认后才会写入.*立即发给 AI.*占用账号额度.*不改文件.*修改项目.*只读讨论.*返回编辑/)
  assert.equal(html.match(/<button type="button"/g)?.length, 3)
  assert.doesNotMatch(html, /type="submit"|autofocus/i)
})
