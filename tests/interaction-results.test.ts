import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AutomaticCheck } from '../shared/automatic.ts'
import { loadComponent } from './render-component.ts'

const { InteractionResults, RepairSummary } = await loadComponent<typeof import('../web/interaction-results.tsx')>('web/interaction-results.tsx')

test('修复前后按方案对应，能区分复验仍出错、无法确认与未再出现问题', () => {
  const a: AutomaticCheck = {slot: 'A', ok: false, detail: '入口故障', trials: []}
  const b: AutomaticCheck = {slot: 'B', ok: true, detail: '', trials: [{kind: 'button', ordinal: 1, outcome: 'error'}]}
  const html = renderToStaticMarkup(createElement(RepairSummary, {before: [a, b], after: [
    {...b, trials: [], unconfirmed: true}, {...a, ok: true},
  ]}))
  assert.match(html, /方案 A.*首屏未能显示.*复验未再发现同类问题.*方案 B.*按钮后报错.*未能确认/)
  assert.match(renderToStaticMarkup(createElement(RepairSummary, {before: [b], after: [b]})), /复验仍有问题/)
})

function render(checks: AutomaticCheck[]) {
  return renderToStaticMarkup(createElement(InteractionResults, { checks }))
}

test('两版分开概括，详情默认收起，区分页面、输入本身和未观察到的变化', () => {
  const html = render([
    { slot: 'A', ok: true, detail: '', trials: [
      { kind: 'button', ordinal: 2, outcome: 'changed' },
      { kind: 'checkbox', ordinal: 1, outcome: 'changed' },
      { kind: 'radio', ordinal: 3, outcome: 'unchanged' },
    ] },
    { slot: 'B', ok: true, detail: '', trials: [
      { kind: 'text', ordinal: 1, outcome: 'input-only' },
      { kind: 'select', ordinal: 2, outcome: 'skipped' },
    ] },
  ])
  assert.equal(html.match(/<details\b/g)?.length, 2)
  assert.doesNotMatch(html, /<details[^>]*open|通过|正确|得分|推荐/)
  assert.match(html, /<summary[^>]*><strong>方案 A<\/strong>.*?2 次页面有变化，1 次没看到变化/)
  assert.match(html, /<summary[^>]*><strong>方案 B<\/strong>.*?1 次只有输入或选择变了，跳过 1 项/)
  assert.match(html, /点击第 2 个按钮/)
  assert.match(html, /切换第 1 个复选框/)
  assert.match(html, /选择第 3 个单选项/)
  assert.match(html, /在第 1 个输入框里打字/)
  assert.match(html, /更改第 2 个下拉框的选项<\/span><span>已跳过/)
})

test('首屏有内容时仍优先指出操作异常，展开后能定位每项', () => {
  const html = render([{ slot: 'A', ok: true, detail: '首屏有内容', trials: [
    { kind: 'button', ordinal: 1, outcome: 'changed' },
    { kind: 'button', ordinal: 3, outcome: 'empty' },
    { kind: 'text', ordinal: 2, outcome: 'error' },
  ] }])
  assert.match(html.split('</summary>')[0], /点击第 3 个按钮后页面变空，另有 1 项异常/)
  assert.match(html, /在第 2 个输入框里打字<\/span><span[^>]*>报错/)
  assert.doesNotMatch(html, /首屏有内容|通过|正确/)
})

test('首屏失败、无可试用控件、全部跳过和没有检查记录分别呈现', () => {
  assert.equal(render([]), '')
  const html = render([
    { slot: 'A', ok: false, detail: '页面没有显示。', trials: [] },
    { slot: 'B', ok: true, detail: '', trials: [] },
  ])
  assert.match(html, /页面没有显示。/)
  assert.match(html, /页面有内容，没找到能自动试用的控件/)
  assert.doesNotMatch(html, /<details/)
  const skipped = render([{ slot: 'A', ok: true, detail: '', trials: [{ kind: 'button', ordinal: 1, outcome: 'skipped' }] }])
  assert.match(skipped, /跳过 1 项/)
  assert.doesNotMatch(skipped, /没看到变化|没找到|页面有变化/)
})
