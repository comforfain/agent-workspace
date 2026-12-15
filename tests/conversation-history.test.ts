import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentInfo } from '../shared/agents.ts'
import type { RunEvent, Session } from '../web/api.ts'
import { loadComponent } from './render-component.ts'

const { AgentContext, Inspector, Timeline } =
  await loadComponent<typeof import('./conversation-components.ts')>('tests/conversation-components.ts')
const engine: AgentInfo = {
  id: 'local', name: '当前引擎', installed: true, version: null, models: [],
  defaultModel: {model: 'current-default', reasoningEffort: 'medium'},
  capabilities: {readOnly: true, write: true, resume: true, streaming: true, cancellation: true, usage: false, interactiveApproval: false},
}
const createdAt = '2026-09-18T02:15:00.000Z'
const session: Session = {
  id: 'session', projectId: 'project', title: '对话', slot: 'B', status: 'succeeded', nativeSessionId: 'native-123',
  createdAt, updatedAt: createdAt, workspacePath: '/work/session-B',
}
function event(id: number, kind: RunEvent['kind'], text: string, runId = 'latest'): RunEvent {
  return {id, kind, text, sessionId: session.id, runId, createdAt}
}
function render(child: ReactElement, agent = engine) {
  return renderToStaticMarkup(createElement(AgentContext.Provider, {value: {agents: [agent], defaultAgentId: agent.id}}, child))
}

test('相邻工具与执行记录按轮次收起，保留先后顺序，错误和回复始终可见', () => {
  const events = [
    event(1, 'user', '读一下目录'), event(2, 'info', '开始处理'), event(3, 'tool', '执行命令 dir'),
    event(4, 'tool', '命令结束'), event(5, 'assistant', '检查完成'), event(6, 'info', '运行结束'),
    event(7, 'tool', '另一轮工具记录', 'another'), event(8, 'error', '没有读取权限', 'another'),
  ]
  const html = render(createElement(Timeline, {events, slot: 'B'}))
  assert.equal(html.match(/<details\b/g)?.length, 3)
  assert.doesNotMatch(html, /<details[^>]*\bopen\b|当前引擎|current-default|medium/)
  assert.match(html, /读一下目录.*<summary.*3 条.*<\/summary>.*开始处理.*执行命令 dir.*命令结束.*<\/details>.*助手 B.*检查完成/s)
  assert.match(html, /运行结束.*<\/details>.*<details.*另一轮工具记录.*<\/details>.*执行错误.*没有读取权限/s)
})

test('正文和长代码作为文本显示，保留缩进，不解析标签或加载远程内容', () => {
  const line = '  const html = "<img src=x>"' + 'x'.repeat(300)
  const text = ['<script>alert(1)</script>', '```tsx', line, '```', '最后一行'].join('\r\n')
  const html = render(createElement(Timeline, {events: [{...event(1, 'assistant', text), createdAt: 'bad'}], slot: 'A'}))
  assert.match(html, /&lt;script&gt;.*<pre[^>]*tabindex="0"[^>]*><code>  const html = .*&lt;img src=x&gt;.*<\/code><\/pre>.*最后一行/is)
  assert.doesNotMatch(html, /<script|<img|<time\b|Invalid Date|\r/)
})

test('行内反引号和长围栏内的短围栏不会吞掉消息', () => {
  const text = ['```单行示例```', '````md', '```js', 'const a = 1', '```', '````', '说明'].join('\n')
  const html = render(createElement(Timeline, {events: [event(1, 'user', text)], slot: 'B'}))
  assert.match(html, /单行示例.*<code>```js\nconst a = 1\n```<\/code>.*说明/s)
})

test('检查器区分当前默认模型与历史记录，只统计本轮，优先使用会话工作目录', () => {
  const events = [
    event(1, 'user', '旧消息', 'old'), event(2, 'tool', '旧工具', 'old'),
    event(3, 'user', '新消息'), event(4, 'tool', '新工具'), event(5, 'assistant', '已完成'),
  ]
  const project = {id: 'project', name: '项目', path: '/work/original'}
  const html = render(createElement(Inspector, {session, project, slot: 'A', events, onClose() {}}))
  assert.match(html, /收起检查器.*本轮完成.*会话.*B.*开始时间.*工具记录.*1 条/s)
  assert.match(html, /当前配置.*默认引擎.*当前引擎.*默认模型.*current-default.*medium.*工作区权限.*只读/s)
  assert.match(html, /\/work\/session-B.*native-123/s)
  assert.doesNotMatch(html, /\/work\/original|实际模型|本轮模型/)
})

test('新会话没有虚构的时间、记录或原生 ID，默认模型缺失时沿用 CLI 提示', () => {
  const panel = createElement(Inspector, {slot: 'A', events: [], onClose() {}})
  const html = render(panel, {...engine, defaultModel: null})
  assert.match(html, /等待消息.*默认模型.*CLI 默认.*只读.*尚未选择项目/s)
  assert.doesNotMatch(html, /开始时间|工具记录|native-123|current-default|已完成/)
  assert.doesNotMatch(renderToStaticMarkup(panel), /CLI 默认|undefined|current-default/)
})

test('会话中断时如实展示状态及项目路径，不借用其他会话的时间或原生 ID', () => {
  const project = {id: 'project', name: '项目', path: '/project/base'}
  const events = [{...event(1, 'user', '其他会话'), sessionId: 'other'}]
  const html = render(createElement(Inspector, {
    session: {...session, status: 'interrupted', nativeSessionId: null, workspacePath: undefined},
    project, slot: 'B', events, onClose() {},
  }))
  assert.match(html, /执行中断.*\/project\/base.*未收到原生会话 ID/s)
  assert.doesNotMatch(html, /开始时间|工具记录|native-123|沿用此会话/)
})
