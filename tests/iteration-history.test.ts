import assert from 'node:assert/strict'
import test from 'node:test'
import { Children, createElement, isValidElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { WebIteration } from '../shared/web-versions.ts'
import { loadComponent } from './render-component.ts'

const {History} = await loadComponent<typeof import('../web/iteration-history.tsx')>('web/iteration-history.tsx')
const first: WebIteration = {
  id: 'first', number: 1, baseId: 'B', status: 'succeeded', request: '放大标题',
  model: 'example-model', reasoningEffort: 'low', path: 'example/worktree', error: null,
  startedAt: '2026-12-12T09:00:00Z', finishedAt: '2026-12-12T09:02:00Z',
  check: {slot: '优化 1', ok: true, trials: [{kind: 'button', ordinal: 1, outcome: 'changed'}], detail: ''},
}
const second: WebIteration = {
  ...first, id: 'second', number: 2, baseId: first.id, request: '保留第一行\n加上 <script> 说明',
  check: {...first.check!, slot: '优化 2'},
}

function props(iterations: WebIteration[], adopted = first.id): ComponentProps<typeof History> {
  return {versions: {revision: 4, iterations, adopted}, disabled: false, view() {}, adopt() {}}
}

function render(options: ComponentProps<typeof History>) {
  return renderToStaticMarkup(createElement(History, options))
}

test('修改记录按编号倒序，保留原始要求、基础版本和折叠的检查依据，查看不会标记为采纳', () => {
  const items = [first, second]
  const html = render({...props(items), visible: second.id})
  assert.deepEqual(items.map(item => item.number), [1, 2])
  assert.match(html, /修改记录.*2 条/)
  assert.doesNotMatch(html, /<details[^>]*open|<script>|复用要求|>采纳优化 1</)
  assert.match(html, /优化 2 · 基于优化 1.*已完成.*保留第一行\n加上 &lt;script&gt; 说明.*disabled="">正在查看.*采纳优化 2/)
  assert.match(html, /采纳优化 2.*优化 1 · 基于方案 B.*已采纳.*放大标题.*查看对比/)
  assert.match(html, /模型、工作区和检查记录.*example-model · low.*example\/worktree.*点击第 1 个按钮/)
})

test('空记录可以切换原始方案，锁定时所有操作都禁用', () => {
  const empty = render(props([], 'B'))
  assert.match(empty, /采纳方案 A.*disabled="">已采纳方案 B.*采纳方案 C.*还没有修改记录/)
  assert.doesNotMatch(empty, /<article|查看对比|复用要求/)
  const locked = render({...props([first], 'C'), disabled: true, reuse() {}})
  assert.match(locked, /查看对比.*采纳优化 1.*复用要求/)
  assert.doesNotMatch(locked, /<button(?![^>]*disabled)/)
})

test('点选历史优先展示修改要求，定位路径默认折叠', () => {
  const html = render(props([{...first, request: '【点选位置 · 手机 · 标题】main > h1\n放大标题'}]))
  assert.match(html, /<p class="iteration-request">放大标题<\/p><details class="iteration-meta"><summary>点选位置 · 历史预览 · 标题<\/summary><code>main &gt; h1<\/code>/)
  assert.doesNotMatch(html, /手机|点选位置 · 电脑/)
  assert.doesNotMatch(html, /【点选位置/)
})

test('未成功、缺少检查、结果未确认及交互出错的版本均不能对比或采纳', () => {
  for (const change of [
    {status: 'failed', error: '<script>失败</script>'}, {status: 'cancelled'}, {status: 'interrupted'},
    {status: 'running'}, {status: 'verifying'}, {status: 'cancelling'}, {check: undefined},
    {check: {...first.check!, ok: false}}, {check: {...first.check!, unconfirmed: true}},
    {check: {...first.check!, trials: [{kind: 'button', ordinal: 1, outcome: 'error'}]}},
  ] satisfies Partial<WebIteration>[]) {
    const html = render(props([{...first, ...change}], 'B'))
    assert.doesNotMatch(html, /查看对比|采纳优化|<script>/)
    if (change.status === 'failed') assert.match(html, /优化未通过.*&lt;script&gt;失败/)
  }
})

test('复用失败记录只把原文带入草稿，不会切换或采纳版本', () => {
  const drafts: string[] = []
  const tree = History({...props([{...second, status: 'failed', check: undefined}], 'B'),
    adopt: () => assert.fail('不能采纳'), view: () => assert.fail('不能切换'), reuse: request => drafts.push(request)})
  function clickReuse(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<{children: ReactNode; onClick: () => void}>(child)) return
      if (child.type === 'button' && child.props.children === '复用要求') child.props.onClick()
      else clickReuse(child.props.children)
    })
  }
  assert.deepEqual(drafts, [])
  clickReuse(tree)
  assert.deepEqual(drafts, [second.request])
})
