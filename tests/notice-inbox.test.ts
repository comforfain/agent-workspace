import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {TaskNotice} from '../web/task-notices.ts'
import {loadComponent} from './render-component.ts'

const {NoticeInbox} = await loadComponent<typeof import('../web/notice-inbox.tsx')>('web/notice-inbox.tsx')
const project = {id: 'project-id', name: '设计工作台', path: 'D:\\private-path'}
const base: TaskNotice = {
  projectId: project.id, taskId: 'task-id', title: '周末阅读清单', kind: 'automatic', runId: 'private-run',
  result: 'complete', at: Date.UTC(2026, 11, 13, 8, 30), read: false,
}
function render(items: TaskNotice[], busy = false) {
  const unexpected = () => assert.fail('打开通知列表不能触发跳转、关闭或标记已读')
  return renderToStaticMarkup(createElement(NoticeInbox, {
    items, projects: [project], busy, onReadAll: unexpected, onClose: unexpected, onView: unexpected,
  }))
}

test('空通知列表给出说明，无浏览器接口时仍可使用工作台内通知', () => {
  const html = render([])
  assert.match(html, /<dialog[^>]*aria-label="任务通知"/)
  assert.match(html, /关闭任务通知.*还没有任务通知/)
  assert.match(html, /当前浏览器无法使用桌面通知.*保留工作台标签页/)
  assert.match(html, /role="switch" aria-label="桌面通知" aria-checked="false"[^>]*disabled/)
  assert.doesNotMatch(html, /全部标为已读|<li>/)
})

test('标出未读和项目来源，保留标题全文，隐藏路径和内部编号', () => {
  const title = '<b>公告</b>' + '超长标题'.repeat(25)
  const html = render([base, {...base, taskId: 'next', title, result: 'attention', read: true}])
  assert.match(html, /1 条未读.*全部标为已读.*自动协作已完成.*<time.*周末阅读清单.*设计工作台.*查看.*需要查看/)
  assert.equal(html.match(/data-unread="true"/g)?.length, 1)
  assert.ok(html.includes('title="&lt;b&gt;公告&lt;/b&gt;' + '超长标题'.repeat(25) + '"'))
  assert.doesNotMatch(html, /<b>公告|private-path|private-run|project-id|task-id/)
})

test('手动协作和停止通知不误报检查通过，全部读过后不再出现批量操作', () => {
  const html = render([
    {...base, kind: 'pair', read: true},
    {...base, kind: 'fusion', read: true, taskId: 'fusion-id'},
    {...base, result: 'cancelled', read: true, taskId: 'stopped'},
  ])
  assert.match(html, /A\/B 执行已结束.*融合 C 执行已结束.*已停止/)
  assert.doesNotMatch(html, /通过|已采纳|已完成|全部标为已读|data-unread/)
})

test('双人协作区分完成、停止和需要查看，不把任何结果写成已采纳', () => {
  const html = render([
    {...base, kind: 'collaboration', attempt: 1},
    {...base, kind: 'collaboration', attempt: 0, result: 'cancelled', taskId: 'stopped'},
    {...base, kind: 'collaboration', attempt: 0, result: 'attention', taskId: 'attention'},
  ])
  assert.match(html, /双人协作已完成.*双人协作已停止.*双人协作需要查看/)
  assert.doesNotMatch(html, /已通过|已采纳|自动协作|A\/B/)
})

test('项目不可用或操作繁忙时阻止跳转，允许返回工作台', () => {
  const missing = render([{...base, projectId: 'unknown'}])
  assert.match(missing, /关闭任务通知.*<li><button[^>]*disabled.*项目不可用/)
  assert.doesNotMatch(missing, /inbox-view|unknown/)
  assert.match(render([base], true), /<li><button[^>]*disabled.*设计工作台/)
})
