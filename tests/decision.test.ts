import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition } from '../server/competition-store.ts'
import { loadComponent } from './render-component.ts'

const { conclusion, AdviceResult } = await loadComponent<typeof import('../web/decision.tsx')>('web/decision.tsx')
const { ReviewForm } = await loadComponent<typeof import('../web/review.tsx')>('web/review.tsx')
const now = '2026-12-12T10:00:00Z'
function sample(scores = [1, 1]): Competition {
  const candidates = scores.map((_, i) => {
    const slot = String.fromCharCode(65 + i)
    return {
      id: 'candidate-' + slot, slot, kind: 'implementation' as const, path: slot, branch: slot,
      executions: [{ id: 'execution-' + slot, slot, model: 'test-' + slot, reasoningEffort: null, startedAt: now, finishedAt: now,
        status: 'succeeded' as const, nativeSessionId: null, usage: null, summary: '', error: null, commands: [], files: [] }],
    }
  })
  return {
    id: 'round', taskId: 'task', status: 'succeeded', startedAt: now, finishedAt: now, handoffRevision: null,
    model: null, reasoningEffort: null, candidates, lanes: [], target: {branch: 'main', head: 'base'},
    acceptance: {
      id: 'run', suiteHash: 'suite', finishedAt: now, suite: {modulePath: 'test.mjs', exportName: 'sum',
        cases: [{name: '求和', args: [2, 3], expected: 5}]},
      lanes: candidates.map(({id, slot, executions}, i) => ({
        candidateId: id, slot, executionId: executions[0].id, passed: scores[i], elapsedMs: i, sourceHash: 'hash',
        results: [{status: scores[i] ? 'passed' : 'failed'}],
        snapshot: {id: 'snapshot-' + slot, hash: 'hash-' + slot, baseCommit: 'base', files: []},
      })),
    },
  }
}

test('平分时不以用量或耗时定胜负，仅在本轮有可选项时开放建议', () => {
  const tie = conclusion(sample())!
  assert.ok(tie.canAsk)
  assert.match(tie.headline, /A、B 都通过了 1 项检查/)
  assert.match(tie.detail, /看不出谁更好/)
  const sole = conclusion(sample([0, 1]))!
  assert.match(sole.detail, /优先考虑方案 B/)
  assert.equal(sole.passed.length, 1)
  const none = conclusion(sample([0, 0]))!
  assert.equal(none.canAsk, false)
  assert.match(none.headline, /还没有方案通过/)
})

test('历史、变更过的执行、未完成或不完整记录不能请求推荐', () => {
  const edits: ((c: Competition) => void)[] = [
    c => { c.acceptance!.legacy = true },
    c => { c.acceptance!.lanes[0].executionId = 'old' },
    c => { c.acceptance!.lanes[0].snapshot = undefined },
    c => { c.acceptance!.lanes[0].snapshot!.baseCommit = 'other' },
    c => { c.candidates[1].executions[0].status = 'interrupted' },
    c => { c.candidates[0].executions[0].finishedAt = null },
    c => { c.status = 'partial' },
    c => { c.acceptance!.lanes.pop() },
    c => { c.target = undefined },
  ]
  for (const edit of edits) {
    const c = sample()
    edit(c)
    assert.ok(!conclusion(c)?.canAsk)
  }
})

test('建议只显示解释和风险，未自动选中，未通过的版本不能一键采纳', () => {
  const html = renderToStaticMarkup(createElement(AdviceResult, {advice: {
    runId: 'run', model: null, choice: null, reason: '没有明显差别', caution: '<script>危险</script>',
  }}))
  assert.match(html, /暂时分不出优劣.*没有明显差别.*还要留意/)
  assert.doesNotMatch(html, /<script>|<button|<input|<details|未看到画面/)
  function choices(c: Competition) {
    return renderToStaticMarkup(createElement(ReviewForm, {competition: c, run: c.acceptance!, disabled: false, busy: false,
      error: '', recommended: 'B', onChoose: () => assert.fail()}))
  }
  assert.match(choices(sample()), /采纳 AI 建议，保存方案 B/)
  assert.doesNotMatch(choices(sample()), /checked=""|确认合并/)
  assert.doesNotMatch(choices(sample([1, 0])), /采纳 AI 建议|AI 推荐/)
})

test('网页代码建议直接标注未看到画面，理由和风险按需展开，平局不指定推荐方案', () => {
  const advice = {runId: 'run', model: '代码模型', choice: 'A', reason: '检查空白输入'.repeat(40), caution: '<script>风险</script>'}
  const automatic = renderToStaticMarkup(createElement(AdviceResult, {advice, automatic: true}))
  const manual = renderToStaticMarkup(createElement(AdviceResult, {advice: {...advice, choice: null}, web: true}))
  assert.match(automatic, /AI 推荐方案 A.*依据代码和本机检查记录，未看到画面。.*<details/)
  assert.match(manual, /AI 暂时分不出优劣.*仅比较代码，未看到画面。.*<details/)
  assert.doesNotMatch(manual, /AI 推荐方案|本机检查记录/)
  for (const html of [automatic, manual]) {
    assert.match(html, /<summary>查看理由和注意事项<\/summary>.*检查空白输入.*还要留意.*&lt;script&gt;风险.*代码模型.*建议在服务重启后失效。.*<\/details>/)
    assert.equal(html.split(advice.reason).length, 2)
    assert.doesNotMatch(html, /<details[^>]*open|<script>|<button|<input/)
  }
})
