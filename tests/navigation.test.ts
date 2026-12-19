import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {Session, Workspace} from '../web/api.ts'
import {loadComponent} from './render-component.ts'

const {SidePanel, Navigation, WorkspaceBar} = await loadComponent<typeof import('../web/navigation.tsx')>('web/navigation.tsx')
const {Shortcuts} = await loadComponent<typeof import('../web/chat-start.tsx')>('web/chat-start.tsx')
const project = {id: 'test', name: '本地 & 示例', path: 'D:\\Projects\\test'}
const session: Session = {
  id: 's', projectId: project.id, title: '调试 <header>', slot: 'B', status: 'running',
  nativeSessionId: null, createdAt: '', updatedAt: '',
}
const workspace: Workspace = {
  projects: [project], sessions: [session], agents: [], defaultProjectPath: project.path, defaultAgentId: '',
}
const unused = () => assert.fail('渲染导航时不能执行操作')

test('窄屏侧栏使用具名 dialog，宽屏直接渲染内容', () => {
  for (const side of ['left', 'right'] as const) {
    const label = side === 'left' ? '项目导航' : '执行检查器'
    const render = (overlay: boolean) => renderToStaticMarkup(createElement(SidePanel, {
      overlay, side, label, close: unused, children: createElement('aside', null, label),
    }))
    assert.equal(render(false), '<aside>' + label + '</aside>')
    assert.match(render(true), /^<dialog.*<aside>.*<\/aside><\/dialog>$/)
    assert.ok(render(true).includes('aria-label="' + label + '"'))
  }
})

test('侧栏区分当前会话和协作任务，转义标题并标明执行状态', () => {
  const render = (tasks: boolean) => renderToStaticMarkup(createElement(Navigation, {
    workspace, project, session, sessions: [session], busy: false, tasks, drawer: false, close: unused,
    home: unused, edit: unused, create: unused, openTasks: unused, find: unused, select: unused, add: unused, resume: unused,
  }))
  const chat = render(false)
  assert.match(chat, /aria-label="Agent Workspace，返回首页"/)
  assert.match(chat, /修改项目.*工作台首页.*新建会话.*协作任务.*快速查找/)
  assert.match(chat, /本地 &amp; 示例/)
  assert.match(chat, /title="调试 &lt;header&gt;" aria-current="page".*aria-label="执行中".*<small>B<\/small>/)
  assert.match(chat, /aria-keyshortcuts="Control\+k Meta\+k"/)
  const tasks = render(true)
  assert.equal(tasks.match(/aria-current="page"/g)?.length, 1)
  assert.match(tasks, /aria-current="page".*协作任务/)
  assert.doesNotMatch(tasks, /title="调试 &lt;header&gt;" aria-current=/)
})

test('侧栏清楚标明当前在首页，试用示例时仍然能返回', () => {
  const render = (demo:boolean) => renderToStaticMarkup(createElement(Navigation, {
    workspace, demo, sessions: [], busy: false, tasks: false, drawer: false, close: unused,
    home: unused, edit: unused, create: unused, openTasks: unused, find: unused, select: unused, add: unused, resume: unused,
  }))
  assert.match(render(false), /打开项目.*aria-current="page".*工作台首页/)
  assert.doesNotMatch(render(true), /aria-current="page"|修改项目/)
  assert.match(render(true), /工作台首页/)
})

test('重名项目在侧栏显示能区分的上级目录，其他项目保持单行', () => {
  const projects = [
    project,
    {id:'a', name:'任务清单', path:'D:\\工作\\绿版\\源码\\任务清单'},
    {id:'b', name:'任务清单', path:'D:/工作/蓝版/源码/任务清单'},
    {id:'c', name:'app', path:'C:\\app'},
    {id:'d', name:'App', path:'D:\\App'},
  ]
  const html = renderToStaticMarkup(createElement(Navigation, {
    workspace: {...workspace, projects}, project: projects[1], sessions: [], busy: false, tasks: false, drawer: false,
    close: unused, home: unused, edit: unused, create: unused, openTasks: unused, find: unused, select: unused, add: unused, resume: unused,
  }))
  assert.match(html, /本地 &amp; 示例<\/span>/)
  for (const label of ['绿版 / 源码', '蓝版 / 源码', 'C:', 'D:']) {
    assert.ok(html.includes('<small dir="auto">' + label + '</small>'))
    assert.ok(html.includes(' · ' + label + '"'))
  }
  assert.equal(html.match(/class="nav-project-tasks"/g)?.length,projects.length)
  assert.ok(html.includes('title="' + projects[1].path + '" aria-current="true"'))
})

test('导航折叠后仍然能看到当前项目和连接故障', () => {
  const html = renderToStaticMarkup(createElement(WorkspaceBar, {
    project, connection: 'offline', navVisible: false, toggleNav: unused, title: '新会话', children: null,
  }))
  assert.match(html, /显示项目导航.*aria-controls="project-navigation".*aria-expanded="false"/)
  assert.match(html, /本地 &amp; 示例.*新会话.*role="status".*实时连接重试中/)
  assert.doesNotMatch(html, /本地服务已连接/)
})

test('新会话的三个快捷入口都不会提交表单，忙碌时全部禁用', () => {
  for (const disabled of [false, true]) {
    const html = renderToStaticMarkup(createElement(Shortcuts, {disabled, fill: unused, openTasks: unused}))
    assert.match(html, /梳理项目结构.*阅读需求文档.*协作任务/)
    const buttons = html.match(/<button\b[^>]+>/g) || []
    assert.equal(buttons.length, 3)
    for (const button of buttons) {
      assert.match(button, /type="button"/)
      assert.equal(button.includes('disabled'), disabled)
    }
  }
})

test('只有会话里有草稿时才提示带入，仍需在协作页确认', () => {
  const html = renderToStaticMarkup(createElement(Shortcuts, {
    disabled: false, hasDraft: true, fill: unused, openTasks: unused,
  }))
  assert.match(html, /type="button" title="[^"]*原会话草稿保留，确认后才会发送".*带入草稿.*新建网页协作任务/)
  assert.doesNotMatch(html, /type="submit"/)
})
