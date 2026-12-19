import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {QueueItem, QueueState} from '../web/task-queue.ts'
import {loadComponent} from './render-component.ts'

const {QueuePanel} = await loadComponent<typeof import('../web/queue-panel.tsx')>('web/queue-panel.tsx')
const project = {id: 'project-id', name: '学习助手', path: 'private-path'}
const item: QueueItem = {
  id: '11111111-1111-4111-9111-111111111111', projectId: project.id, binding: 'private-binding',
  goal: '学习计划｜<b>下一项</b>', modelA: 'model-a', modelB: 'model-b', reviewer: 'model-review',
  pipeline: false, repair: false, status: 'waiting',
  assignments: {A: {agentId: 'codex'}, B: {agentId: 'codex'}},
}
const next: QueueItem = {
  ...item, id: '22222222-2222-4222-9222-222222222222', goal: '第二项', pipeline: true, repair: true,
}
const unexpected = () => assert.fail('只打开队列不能调用操作')
function render(items: QueueItem[], mode: QueueState['mode'] = 'draft', message?: string) {
  return renderToStaticMarkup(createElement(QueuePanel, {
    queue: {items, mode, message}, projects: [project],
    onMove: unexpected, onRemove: unexpected, onPause: unexpected, onStart: unexpected,
    onView: unexpected, onClear: unexpected, onCheck: unexpected,
  }))
}

test('同名项目在队列摘要和展开明细中都可区分，调换顺序后仍对应原目标', () => {
  const projects=['A','B'].map(id=>({id,name:'Demo',path:'D:\\'+id+'\\Demo'}))
  const items=[{...item, projectId:'A',goal:'第一项'},{...next,projectId:'B'}]
  const view = (order:QueueItem[]) => renderToStaticMarkup(createElement(QueuePanel,{
    queue:{items:order,mode:'draft'},projects,
    onMove:unexpected,onRemove:unexpected,onPause:unexpected,onStart:unexpected,
    onView:unexpected,onClear:unexpected,onCheck:unexpected,
  }))
  const html = view(items)
  assert.match(html,/第一项.*Demo · A.*所属项目.*Demo · A.*第二项.*Demo · B.*所属项目.*Demo · B/)
  assert.match(view(items.toReversed()),/第二项.*Demo · B.*所属项目.*Demo · B.*第一项.*Demo · A.*所属项目.*Demo · A/)
  assert.doesNotMatch(html,/D:\\|private-binding/)
})

test('空队列引导从计划页加入，无启动或清空操作', () => {
  const html = render([])
  assert.match(html, /查看协作计划.*加入队列/)
  assert.doesNotMatch(html, /<button|<form/)
})

test('启动前可展开逐项核对模型、需求和授权，只有相邻等待项可以移动', () => {
  const html = render([item, next])
  assert.match(html, /共 2 项 · 合计最多调用 11 次/)
  assert.match(html, /学习计划<\/strong>.*学习助手.*最多 3 次.*&lt;b&gt;下一项&lt;\/b&gt;/)
  assert.match(html, /model-a.*model-b.*model-review.*完整协作.*未选.*自动修复.*未选/)
  assert.match(html, /最多 8 次.*完整协作.*已选.*自动修复.*已选/)
  assert.match(html, /待执行 2 项，最多调用模型 11 次.*保留工作台标签页.*代码改动.*独立 Git 工作区.*不自动采纳或合并.*确认并按顺序启动/)
  assert.match(html, /刷新或遇到异常会暂停后续任务.*不重复提交.*启动时的当前分支/)
  assert.match(html, /aria-label="上移第 1 项" disabled/)
  assert.match(html, /aria-label="下移第 2 项" disabled/)
  assert.doesNotMatch(html, /aria-label="下移第 1 项" disabled|aria-label="上移第 2 项" disabled/)
  assert.doesNotMatch(html, /private-|11111111|<b>下一项|清空已结束记录|<form/)
})

test('已启动和暂停期间仍在执行的任务不可重复授权，排队项不可移到执行中任务之前', () => {
  const active: QueueItem = {...item, taskId: 'task-id', status: 'active', stage: 'advising'}
  const running = render([active, next], 'running')
  assert.match(running, /AI 比较代码.*查看任务.*待执行 1 项，最多调用模型 8 次.*暂停后续任务/)
  assert.doesNotMatch(running, /移除|上移|确认并按顺序启动|确认继续队列|task-id/)
  const paused = render([active, next], 'paused')
  assert.match(paused, /上移第 2 项" disabled.*移除第 2 项/)
  assert.doesNotMatch(paused, /移除第 1 项|确认继续队列|>暂停后续任务<\/button>/)
  assert.doesNotMatch(render([{...active, status: 'starting'}, next], 'paused'), /查看任务|确认继续队列/)
})

test('启动回执不明时只可核对，已明确结束的异常任务允许确认继续', () => {
  const pending = render([{...item, taskId: 'task-id', status: 'uncertain'}, next], 'paused', '请检查回执')
  assert.match(pending, /请检查回执.*核对启动结果/)
  assert.equal(pending.match(/<button/g)?.length, 1)
  const paused = render([{...item, status: 'attention', taskId: 'task-id'}, next], 'paused')
  assert.match(paused, /需要查看.*查看任务.*待执行 1 项，最多调用模型 8 次.*确认继续队列/)
  const missing = render([{...item, projectId: 'gone'}])
  assert.match(missing, /项目不可用.*<button[^>]*disabled[^>]*>确认并按顺序启动/)
})

test('运行中断线提示核对进度，已完成的结果仍能打开', () => {
  const html = render([{...item, taskId: 'done', status: 'complete'},
    {...next, taskId: 'current', status: 'uncertain', stage: 'checking'}], 'paused')
  assert.match(html, /执行进度待核对.*查看结果.*核对执行进度/)
  assert.doesNotMatch(html, /核对启动结果|确认继续队列|查看任务/)
})

test('结束后区分成功和停止，清空说明保留真实任务', () => {
  const done = render([{...item, status: 'complete', taskId: 'task-id'}, {...next, status: 'cancelled'}], 'done')
  assert.match(done, /已完成 1 \/ 2 项.*查看结果.*已停止.*仍可在各项目中查看任务和结果.*清空已结束记录/)
  assert.doesNotMatch(done, /确认继续队列|移除第|确认并按顺序启动/)
  assert.doesNotMatch(render([{...item, status: 'attention'}], 'paused'), /确认继续队列|清空已结束记录/)
})
