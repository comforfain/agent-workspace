import assert from 'node:assert/strict'
import test from 'node:test'
import type { LayoutIssue, LayoutSample } from '../shared/layout.ts'
import { inspectLayout, layoutReport, LayoutSuggestions } from '../server/layout-analysis.ts'

function screen(...kinds: LayoutIssue['kind'][]): LayoutSample {
  return {issues: kinds.map(kind => ({kind, count: 1})), headings: 2, controls: 6, textLength: 150}
}
const clear = {desktop: screen()}
const initial = {desktop: screen('orphan', 'small', 'contrast')}

test('检查和修复建议只使用电脑首屏，干净页面不提供自动优化入口', () => {
  const {suggestion, verdict} = layoutReport(clear)
  assert.equal(suggestion, '')
  assert.equal(verdict, 'clear')
  const result = layoutReport(initial)
  assert.match(result.suggestion, /电脑 1100×720.*末行.*12px.*对比度/)
  assert.doesNotMatch(result.suggestion, /手机|390×610|另一种尺寸/)
  assert.equal(result.verdict, 'fix')
  assert.equal(result.reasons.length, 3)
  assert.equal(layoutReport(initial, clear).verdict, 'better')
  assert.equal(layoutReport(clear, clear).verdict, 'uncertain')
})

test('电脑标题修好但任务卡片跨过首屏，或者出现横向溢出时优先说明风险', () => {
  const report = layoutReport(initial, {desktop: screen('clipped')})
  assert.equal(report.verdict, 'keep')
  assert.match(report.reasons[0], /电脑.*首屏底边/)
  assert.match(report.reasons[1], /标题/)
  assert.equal(layoutReport(initial, {desktop: screen('overflow')}).verdict, 'keep')
  assert.equal(layoutReport({desktop: screen('clipped')}, {desktop: screen('clipped')}).verdict, 'uncertain')
})

test('通过移出文字、标题或控件来减少首屏问题不会得到推荐', () => {
  for (const reduction of [{controls: 5}, {headings: 1}, {textLength: 80}]) {
    assert.equal(layoutReport(initial, {desktop: {...screen(), ...reduction}}).verdict, 'keep')
  }
})

test('旧记录的其他尺寸不影响复查，不会用手机记录代替电脑首屏', () => {
  const legacy = {...clear, phone: screen('clipped')}
  assert.deepEqual(layoutReport(legacy), layoutReport(clear))
  assert.deepEqual(layoutReport(initial, legacy), layoutReport(initial, clear))
  const missing = JSON.parse('{"phone":{}}')
  assert.throws(() => layoutReport(missing), {statusCode: 409})
  assert.throws(() => layoutReport(clear, missing), {statusCode: 409})
})

test('每批页面只测一次电脑首屏，缺失任何一个样本均停止比较', async () => {
  const pages = ['A', 'B'].map(slot => ({source: {slot, candidateId: slot, executionId: slot,
    entry: 'index.html', html: '<p>' + slot + '</p>', snapshotHash: slot, images: {}, styles: {}}}))
  const signal = new AbortController().signal
  const calls: string[] = []
  const report = await inspectLayout(pages, async (sources, size) => {
    assert.deepEqual(sources, pages.map(page => page.source))
    calls.push(size)
    return [initial.desktop, clear.desktop]
  }, signal)
  assert.deepEqual(calls, ['desktop'])
  assert.deepEqual(report, layoutReport(initial, clear))
  await assert.rejects(inspectLayout(pages, async () => [clear.desktop], signal), {statusCode: 409})
})

test('建议限定任务、来源和版本，过期或重新检查后不能再发起旧请求', t => {
  t.mock.timers.enable({apis: ['Date'], now: 1})
  const pending = new LayoutSuggestions()
  const inspect = () => pending.prepare('task', 'v1', layoutReport(initial))
  const first = inspect()
  const read = () => pending.read('task', 'v1', first.fingerprint)
  assert.equal(read(), first.suggestion)
  assert.throws(() => pending.read('other', 'v1', first.fingerprint), /失效/)
  assert.throws(() => pending.read('task', 'v2', first.fingerprint), /失效/)
  const next = inspect()
  assert.throws(read, /失效/)
  t.mock.timers.tick(600000)
  assert.throws(() => pending.read('task', 'v1', next.fingerprint), /失效/)
  const last = inspect()
  pending.prepare('task', 'v1', layoutReport(clear))
  assert.throws(() => pending.read('task', 'v1', last.fingerprint), /失效/)
})
