import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {Session, Workspace} from '../web/api.ts'
import {loadComponent} from './render-component.ts'

const {QuickFind, findWorkspaceItems} = await loadComponent<typeof import('../web/quick-find.tsx')>('web/quick-find.tsx')
const projects = [
  {id: 'one', name: 'Design 工具箱', path: 'D:\\Code\\Studio'},
  {id: 'two', name: '阅读清单', path: 'D:\\Work\\Reading'},
]
function session(id: string, projectId: string, title: string, day: number): Session {
  const time = new Date(Date.UTC(2026, 1, day)).toISOString()
  return {id, projectId, title, createdAt: time, updatedAt: time, status: 'idle', slot: 'A',
    nativeSessionId: '内部编号', workspacePath: '临时工作区'}
}
const workspace: Workspace = {
  projects, agents: [], defaultAgentId: '', defaultProjectPath: '',
  sessions: [session('one', 'one', '首页 UI', 1), session('two', 'two', '首页设计', 2),
    session('draft', 'two', '', 3), session('orphan', 'missing', '丢失项目', 4)],
}

test('跨项目查找名称、路径和会话标题，忽略首尾空格、大小写和路径分隔符', () => {
  for (const query of ['  dESign  ', 'code/STUDIO', 'D:\\Code', '工具箱']) {
    assert.deepEqual(findWorkspaceItems(workspace, query), [{kind: 'project', item: projects[0]}])
  }
  assert.deepEqual(findWorkspaceItems(workspace, ' ui '), [
    {kind: 'session', item: workspace.sessions[0], project: projects[0]},
  ])
  assert.deepEqual(findWorkspaceItems(workspace, '首页').map(result => result.item.id), ['two', 'one'])
  assert.equal(workspace.sessions[0].id, 'one')
})

test('不匹配会话内部元数据，跳过无法定位的会话，保留未命名会话', () => {
  for (const term of ['临时工作区', '内部编号', '丢失项目', '不存在']) {
    assert.deepEqual(findWorkspaceItems(workspace, term), [])
  }
  assert.deepEqual(findWorkspaceItems(workspace, '未命名会话'), [
    {kind: 'session', item: workspace.sessions[2], project: projects[1]},
  ])
  assert.equal(findWorkspaceItems(workspace, '  ').length, 5)
})

function render(data: Workspace) {
  const unexpected = () => assert.fail('显示结果时不应打开或切换会话')
  return renderToStaticMarkup(createElement(QuickFind, {
    workspace: data, onClose: unexpected, onProject: unexpected, onSession: unexpected,
  }))
}

test('快速查找用可访问的选项列表区分项目和会话，标明归属并保留长标题全文', () => {
  const title = '长标题'.repeat(80)
  const html = render({...workspace, sessions: [session('one', 'two', title, 3)]})
  assert.match(html, /<dialog[^>]*aria-label="快速查找"/)
  assert.match(html, /role="combobox".*aria-activedescendant=/)
  assert.match(html, /role="listbox"/)
  assert.equal(html.match(/role="option"/g)?.length, 3)
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1)
  assert.ok(html.includes('title="' + title + '"'))
  assert.ok(html.includes('阅读清单 · ' + projects[1].path))
  assert.match(html, />项目<.*>会话</)
  assert.doesNotMatch(html, /内部编号|临时工作区/)
})

test('空工作台显示提示，不引用不存在的活动项', () => {
  const html = render({...workspace, projects: [], sessions: []})
  assert.match(html, /还没有本地项目/)
  assert.doesNotMatch(html, /aria-activedescendant|role="option"/)
})
