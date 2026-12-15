import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition } from '../server/competition-store.ts'
import type { Recommendation, RecommendationPreview, VisualPreview } from '../shared/visual.ts'
import { loadComponent } from './render-component.ts'

const { matchesVisualPreview, matchesRecommendationPreview, matchesRecommendation,
  VisualAdvice, VisualConsent, VisualResult, RecommendationResult } =
  await loadComponent<typeof import('../web/visual-advice.tsx')>('web/visual-advice.tsx')

function shots(): VisualPreview {
  return {
    version: 'verified', goal: '做一个阅读计划页面', token: 'private-token', expiresAt: Date.now() + 60_000, size: 'desktop',
    images: [{slot: 'A', src: 'data:image/png;base64,YQ=='}, {slot: 'B', src: 'data:image/png;base64,Yg=='}],
  }
}

test('截图确认仅接受同一版本、未过期且顺序完整的两张电脑首屏 PNG', () => {
  const preview = shots()
  const [a, b] = preview.images
  assert.ok(matchesVisualPreview(preview, 'verified'))
  assert.ok(!matchesVisualPreview(preview, 'other'))
  assert.ok(!matchesVisualPreview({...preview, size: 'phone'}, 'verified'))
  for (const change of [
    {expiresAt: Date.now()}, {expiresAt: Infinity}, {token: ' '}, {goal: ''}, {images: [a]}, {images: [b, a]},
    {images: [a, a]}, {images: [a, b, b]}, {images: [a, {...b, src: 'https://example.invalid/b.png'}]},
    {images: [a, {...b, src: 'data:image/svg+xml;base64,Yg=='}]},
  ]) assert.ok(!matchesVisualPreview({...preview, ...change}, 'verified'))
})

test('图片核对展示本次发送范围和可取消操作，两张都加载前无法发送且不渲染凭证', () => {
  const preview = shots()
  const html = renderToStaticMarkup(createElement(VisualConsent, {
    preview, model: '离线模型', disabled: false, dismiss: () => assert.fail(), send: () => assert.fail(),
  }))
  assert.equal(html.match(/<img\b/g)?.length, 2)
  for (const item of preview.images) assert.ok(html.includes('src="' + item.src + '"'))
  assert.match(html, /电脑首屏.*1100 × 720/)
  assert.ok(html.includes(preview.goal))
  assert.match(html, /敏感信息.*两张截图和任务目标.*离线模型.*一次账号配额/)
  assert.match(html, /<button[^>]*disabled[^>]*>确认发送并比较<\/button>.*>取消<\/button>/)
  assert.doesNotMatch(html, /private-token|合并|采纳/)
})

test('视觉建议独立于代码点评，标注设备和模型且不提供自动采纳操作', () => {
  const advice = {choice: 'B', reason: '字号更清楚', caution: '<script>误导</script>', runId: 'verified', model: '评审模型'}
  const html = renderToStaticMarkup(createElement(VisualResult, {size: 'desktop', advice}))
  assert.match(html, /视觉上更推荐方案 B.*电脑首屏截图.*<details[^>]*><summary>查看理由和注意事项<\/summary>/)
  assert.match(html, /<\/summary>.*字号更清楚.*还要留意.*&lt;script&gt;误导.*评审模型.*不会自动选择或合并.*<\/details>/)
  assert.doesNotMatch(html, /<details[^>]*open|<script|<button|<input/)
  const tie = renderToStaticMarkup(createElement(VisualResult, {size: 'phone', advice: {...advice, choice: null}}))
  assert.match(tie, /两版各有特点.*历史首屏截图/)
  assert.doesNotMatch(tie, /推荐方案|手机|电脑首屏/)
})

test('缺失默认引擎时保留手动比较提示，不出现可发送图片的按钮', () => {
  const html = renderToStaticMarkup(createElement(VisualAdvice, {
    competition: {id: 'round', taskId: 'task'} as Competition, version: 'v', busy: false, disabled: false,
    onBusy: () => assert.fail(), onAdvice: () => assert.fail(),
  }))
  assert.match(html, /暂不支持截图评审/)
  assert.doesNotMatch(html, /<button|<img/)
})

function trio(): RecommendationPreview {
  const preview = shots()
  return {...preview, acceptance: '能点击勾选', model: '测试模型',
    images: [...preview.images, {slot: 'C', src: 'data:image/png;base64,Yw=='}],
    materials: ['A', 'B', 'C'].map(slot => ({slot,
      files: [{path: 'Preview.tsx', content: '<button>' + slot + '</button>'}],
      trials: [{kind: 'button', ordinal: 1, outcome: 'changed'}],
    }))}
}

test('三版综合推荐单独校验截图、检查标准、模型、变更源码及试用材料', () => {
  const preview = trio()
  assert.ok(matchesRecommendationPreview(preview, 'verified'))
  assert.ok(!matchesVisualPreview(preview, 'verified'))
  assert.ok(!matchesRecommendationPreview({...preview, size: 'phone'}, 'verified'))
  const [a, b, c] = preview.materials
  for (const change of [
    {model: ''}, {acceptance: ' '}, {expiresAt: Date.now()}, {version: 'old'},
    {images: preview.images.slice(0, 2)}, {images: preview.images.toReversed()},
    {materials: [a, b]}, {materials: [b, a, c]}, {materials: [a, b, {...c, files: []}]},
    {materials: [a, b, {...c, files: [{path: '', content: 'text'}]}]},
    {materials: [a, b, {...c, trials: [{...c.trials[0], ordinal: 0}]}]},
    {materials: [a, b, {...c, trials: [{...c.trials[0], outcome: 'error' as const}]}]},
  ]) assert.ok(!matchesRecommendationPreview({...preview, ...change}, 'verified'))

  const html = renderToStaticMarkup(createElement(VisualConsent, {
    preview, model: '旧模型', disabled: false, dismiss: () => assert.fail(), send: () => assert.fail(),
  }))
  assert.equal(html.match(/<img\b/g)?.length, 3)
  assert.match(html, /放大方案 C 的截图.*<details.*任务目标.*能点击勾选.*点击第 1 个按钮.*页面有变化.*Preview.tsx/)
  assert.match(html, /&lt;button&gt;C&lt;\/button&gt;/)
  assert.match(html, /三张首屏截图.*测试模型.*一次账号配额.*不会自动选择或合并/)
  assert.match(html, /<button[^>]*disabled[^>]*>确认发送并获取推荐<\/button>.*>取消<\/button>/)
  assert.doesNotMatch(html, /旧模型|private-token|<button>C<\/button>/)
})

test('综合结论可推荐 C 或保留判断，逐版说明折叠展示并拒绝错版和不完整的结果', () => {
  const recommendation: Recommendation = {choice: 'C', size: 'phone', reason: '入口醒目', caution: '标题换行',
    runId: 'verified', model: '测试模型',
    comparison: ['A', 'B', 'C'].map(slot => ({slot, visual: slot + ' 的首屏', code: slot + ' 的交互'}))}
  assert.ok(matchesRecommendation(recommendation, 'verified'))
  assert.ok(!matchesRecommendation(recommendation, 'other'))
  for (const change of [{choice: 'D'}, {caution: ' '}, {comparison: recommendation.comparison.slice(0, 2)},
    {comparison: recommendation.comparison.toReversed()}, {comparison: recommendation.comparison.map(item => ({...item, code: ''}))}]) {
    assert.ok(!matchesRecommendation({...recommendation, ...change}, 'verified'))
  }
  const html = renderToStaticMarkup(createElement(RecommendationResult, {recommendation}))
  assert.match(html, /AI 推荐方案 C.*历史首屏截图、代码与操作抽查.*<details[^>]*><summary>查看三版差异、理由和注意事项<\/summary>/)
  assert.match(html, /<\/summary>.*入口醒目.*标题换行.*历史首屏.*不会自动选择或合并.*A 的首屏.*B 的交互.*C 的交互.*<\/details>/)
  assert.doesNotMatch(html, /手机|电脑首屏/)
  assert.equal(html.match(/<details\b/g)?.length, 1)
  assert.equal(html.match(/入口醒目/g)?.length, 1)
  assert.doesNotMatch(html, /<details[^>]*open|采纳|<button/)
  const embedded = renderToStaticMarkup(createElement(RecommendationResult, {
    recommendation, embedded: true, disabled: true, reset: () => assert.fail(),
  }))
  assert.match(embedded, /AI 推荐方案 C.*<button[^>]*disabled[^>]*>重新比较<\/button>/)
  assert.match(embedded, /入口醒目.*标题换行.*<details[^>]*><summary>查看三版差异<\/summary>.*C 的交互/)
  assert.equal(embedded.match(/<details\b/g)?.length, 1)
  recommendation.choice = null
  assert.ok(matchesRecommendation(recommendation, 'verified'))
  assert.match(renderToStaticMarkup(createElement(RecommendationResult, {recommendation})), /AI 暂时无法选出更好的一版/)
})

test('自动三版推荐按电脑首屏校验，兼容带旧统计的记录，拒绝缺少电脑统计或版本不符的结果', () => {
  const sample = {headings: 2, controls: 3, textLength: 86, issues: []}
  const screens = {desktop: sample}
  const recommendation: Recommendation = {choice: 'B', size: 'layout', reason: '三个操作都在首屏', caution: '还有小字',
    runId: 'abc', model: '测试模型', layouts: {A: screens, B: screens, C: screens},
    comparison: ['A', 'B', 'C'].map(slot => ({slot, visual: slot + ' 的排版', code: slot + ' 的交互'}))}
  assert.ok(matchesRecommendation(recommendation, 'abc'))
  const legacy = {phone: sample, desktop: sample}
  assert.ok(matchesRecommendation({...recommendation, layouts: {A: legacy, B: legacy, C: legacy}}, 'abc'))
  const missingDesktop = JSON.parse(JSON.stringify(recommendation))
  missingDesktop.layouts.A = {phone: sample}
  assert.ok(!matchesRecommendation(missingDesktop, 'abc'))
  assert.ok(!matchesRecommendation(recommendation, 'xyz'))
  assert.ok(!matchesRecommendation({...recommendation, layouts: undefined}, 'abc'))
  const missing = structuredClone(recommendation)
  missing.layouts!.C.desktop.controls = -1
  assert.ok(!matchesRecommendation(missing, 'abc'))
  const html = renderToStaticMarkup(createElement(VisualAdvice, {
    recommend: true, competition: {id: 'round', taskId: 'task'} as Competition, version: 'abc', busy: false,
    disabled: false, onBusy: () => assert.fail(), onAdvice: () => assert.fail(), previous: recommendation,
  }))
  assert.match(html, /AI 推荐方案 B.*排版统计.*未发送截图.*<details.*查看三版差异/)
  assert.match(html, /<\/summary>.*三个操作都在首屏.*还有小字.*首屏排版统计.*未发送截图.*排版检查.*C 的排版/)
  assert.doesNotMatch(html, /<details[^>]*open|<img|undefined|确认发送|暂不支持截图评审|手机/)
})
