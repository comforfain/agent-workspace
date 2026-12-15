import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentInfo } from '../shared/agents.ts'
import { loadComponent } from './render-component.ts'

const { AutomaticStart, appendGoal, automaticAttempt, AgentContext } =
  await loadComponent<typeof import('./automatic-start-components.ts')>('tests/automatic-start-components.ts')
const agent: AgentInfo = {
  id: 'fixture', name: '本机引擎', installed: true, version: null,
  defaultModel: {model: 'test-model', reasoningEffort: 'medium'}, models: [{model: 'other-model', efforts: ['low']}],
  capabilities: {readOnly: true, write: true, cancellation: true, usage: false, streaming: false,
    resume: false, interactiveApproval: false},
}

function render(initialGoal?: string, storedGoal?: string, attemptedGoal?: string) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const assignments = { A: {agentId: agent.id}, B: {agentId: agent.id} }
  // 离线模拟当前项目的草稿。即使存储中混入旧授权，也必须重新确认。
  const saved = storedGoal === undefined ? null : JSON.stringify({
    goal: storedGoal, assignments, confirmPipeline: true, confirmRepair: true,
    attempt: attemptedGoal && automaticAttempt(attemptedGoal, assignments),
  })
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => key === 'agent-workspace.task.demo.automatic' ? saved : null,
  } })
  try {
    return renderToStaticMarkup(createElement(AgentContext.Provider, {value: {agents: [agent], defaultAgentId: agent.id}},
      createElement(AutomaticStart, {
        project: {id: 'demo', name: '示例', path: 'demo'}, initialGoal, onCreated: () => assert.fail('不得自动创建任务'),
      })))
  } finally {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
}

test('首屏只有一句需求和本机计划入口，显示分工及预计用量，不挂载任何执行授权', () => {
  const html = render()
  assert.equal(html.match(/<textarea\b/g)?.length, 1)
  assert.match(html, /填入示例.*阅读清单.*学习计划.*灵感画廊/)
  assert.match(html, /<b>A<\/b>test-model.*<b>B<\/b>other-model.*查看协作计划/)
  assert.match(html, /不调用模型.*确认后默认最多调用 3 次.*请勿输入敏感信息/)
  assert.match(html, /<button type="submit"[^>]*disabled/)
  assert.doesNotMatch(html, /确认并开始|type="checkbox"|调整模型|<select\b/)
  const restored = render(undefined, '上次输入')
  assert.match(restored, /<textarea[^>]*>上次输入<\/textarea>.*查看示例.*查看协作计划/)
  assert.doesNotMatch(restored, /确认并开始|type="checkbox"|<button type="submit"[^>]*disabled/)
})

test('本机计划显示真实模型及评审依据，最终执行须单独点击，不能通过表单隐式提交', () => {
  const html = render('做一个日程表 <script>')
  assert.match(html, /确认协作计划.*示例.*日程表 &lt;script&gt;.*修改需求.*分头制作两版网页/)
  const models = html.match(/<details class="automatic-models"><summary>(.*?)<\/summary>(.*?)<\/details>/)
  assert.ok(models)
  assert.match(html, /自动检查.*页面能否显示.*每版最多试用 3 个.*AI 比较两版.*本机引擎 test-model · medium.*代码和操作结果.*不发送截图/)
  assert.match(models[1], /<b>A<\/b>test-model.*<b>B<\/b>other-model.*调整模型/)
  assert.doesNotMatch(models[1], /medium|Preview\.tsx|推理档位/)
  assert.match(models[2], /方案 A.*方案 B.*test-model · medium.*推理档位/)
  assert.match(html, /请勿输入敏感信息.*最多 3 次模型调用.*确认并开始/)
  assert.match(html, /正在检查项目文件.*<button type="button"[^>]*aria-describedby="automatic-privacy automatic-consent"[^>]*disabled[^>]*>确认并开始/)
  assert.doesNotMatch(html, /<script>|<form|type="submit"|<textarea|<input[^>]+checked/)
})

test('只有相同需求和模型才显示找回提示，不继承旧授权', () => {
  const retry = render('页面一', '页面一', ' 页面一 ')
  assert.match(retry, /同一需求和模型重试只会打开原任务/)
  assert.doesNotMatch(retry, /<input[^>]+checked/)
  assert.doesNotMatch(render('页面二', '页面二', '页面一'), /重试只会打开原任务/)
})

test('空协作草稿可直接带入需求，仍可返回修改，授权必须手动勾选', () => {
  for (const empty of [undefined, '', '  ']) {
    const html = render('  我的页面  ', empty)
    assert.match(html, /已带入会话草稿，确认后才会发送/)
    assert.match(html, /我的页面.*修改需求.*最多 3 次模型调用/)
    assert.doesNotMatch(html, /追加到需求末尾|<textarea[^>]*readonly|<button type="submit"[^>]*disabled/i)
    const options = html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? []
    assert.equal(options.length, 2)
    for (const option of options) assert.doesNotMatch(option, /\b(checked|required|disabled)\b/)
  }
  assert.doesNotMatch(render('   '), /已带入|追加到需求末尾/)
  assert.doesNotMatch(render('我的页面', '我的页面'), /<input[^>]+checked/)
  assert.match(render('第二段', '首段\n第二段'), /<textarea[^>]*>首段\n第二段<\/textarea>/)
})

test('两份草稿不同则先保留协作草稿，用户选择追加后保留原文，再带入也不会重复', () => {
  const html = render('支持手机', '阅读清单')
  assert.match(html, /<button type="button">追加到需求末尾<\/button>.*<button type="button">忽略<\/button>/)
  assert.match(html, /<textarea[^>]*>阅读清单<\/textarea>/)
  assert.match(html, /查看带入的文字.*支持手机.*<button type="submit"[^>]*disabled/)
  assert.doesNotMatch(html, /确认并开始|确认协作计划/)
  const merged = appendGoal('阅读清单', '支持手机')
  assert.equal(merged, '阅读清单\n支持手机')
  assert.equal(appendGoal(merged, '支持手机'), merged)
  assert.doesNotMatch(render('支持手机', merged), /追加到需求末尾/)
  assert.doesNotMatch(render('阅读清单', ' 阅读清单 '), /追加到需求末尾/)
})

test('超过上限不会截断会话草稿，追加计算换行长度，先解决冲突才能提交', () => {
  const exact = '字'.repeat(10000)
  const long = render(exact + '尾')
  assert.ok(long.includes(exact + '尾</textarea>'))
  assert.match(long, /已保留全文.*<button type="submit"[^>]*disabled/)
  assert.match(render(exact), /确认协作计划.*确认并开始/)
  const conflict = render('新', exact.slice(1))
  assert.match(conflict, /<button type="button" disabled="">追加到需求末尾.*追加后将超过 10000 字/)
  assert.match(conflict, /忽略.*<button type="submit"[^>]*disabled/)
  assert.match(render('新', exact.slice(2)), /<button type="button">追加到需求末尾/)
})
