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
    create: unused, openTasks: unused, find: unused, select: unused, add: unused, resume: unused,
  }))
  const chat = render(false)
  assert.match(chat, /本地 &amp; 示例/)
  assert.match(chat, /title="调试 &lt;header&gt;" aria-current="page".*aria-label="执行中".*<small>B<\/small>/)
  assert.match(chat, /aria-keyshortcuts="Control\+k Meta\+k"/)
  const tasks = render(true)
  assert.equal(tasks.match(/aria-current="page"/g)?.length, 1)
  assert.match(tasks, /aria-current="page".*协作任务/)
  assert.doesNotMatch(tasks, /title="调试 &lt;header&gt;" aria-current=/)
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
