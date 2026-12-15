import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Candidate, CandidateExecution, Competition } from '../server/competition-store.ts'
import type { AcceptanceLane, AcceptanceRun } from '../shared/acceptance.ts'
import { loadComponent } from './render-component.ts'

const { FileComparison } = await loadComponent<typeof import('../web/comparison.tsx')>('web/comparison.tsx')
const startedAt = '2026-12-12T12:00:00Z'
const finishedAt = '2026-12-12T12:01:05Z'

function candidate(slot: string, spec: Partial<CandidateExecution> = {}): Candidate {
  return {
    id: 'candidate-' + slot, slot, kind: slot === 'C' ? 'fusion' : 'implementation', path: 'work/' + slot, branch: 'team/' + slot,
    executions: [{
      id: 'execution-' + slot, slot, agentId: 'codex', model: 'model-' + slot, reasoningEffort: 'medium',
      status: 'succeeded', startedAt, finishedAt, nativeSessionId: null, summary: '', error: null,
      files: [], commands: [], usage: null, ...spec,
    }],
  }
}

function lane(slot: string, overrides: Partial<AcceptanceLane> = {}): AcceptanceLane {
  return {
    slot, candidateId: 'candidate-' + slot, executionId: 'execution-' + slot, sourceHash: 'source-' + slot,
    passed: 2, results: [{status: 'passed'}, {status: 'passed'}], elapsedMs: 5,
    snapshot: { id: 'snapshot-' + slot, baseCommit: 'base', hash: 'hash-' + slot,
      files: [{path: 'sum.mjs', status: 'modified', hash: 'file-' + slot, mode: '100644', size: 24}] },
    ...overrides,
  }
}

function view(candidates: Candidate[], lanes?: AcceptanceLane[], legacy = false) {
  const acceptance: AcceptanceRun | undefined = lanes && {
    id: 'run', finishedAt, suiteHash: 'suite-hash', lanes, legacy,
    suite: { modulePath: 'sum.mjs', exportName: 'sum', cases: [
      {name: 'zero', args: [0, 0], expected: 0}, {name: 'addition', args: [1, 2], expected: 3},
    ] },
  }
  const competition: Competition = {
    id: 'comp', taskId: 'task', status: 'succeeded', candidates, lanes: [], acceptance,
    model: 'unused-model', reasoningEffort: null, startedAt, finishedAt, handoffRevision: null,
  }
  return renderToStaticMarkup(createElement(FileComparison, {competition}))
}

test('逐候选比较最近一次执行、实际用量与成功、失败、异常用例，未报告的数值不计零', () => {
  const a = candidate('A', {reasoningEffort: 'high', usage: {inputTokens: 7850, outputTokens: 0, cachedInputTokens: 3210}})
  a.executions.unshift({...a.executions[0], id: 'prior', model: 'obsolete-model'})
  const html = view([a, candidate('B'), candidate('C'), candidate('D')], [
    lane('B', {passed: 0, results: [{status: 'failed'}, {status: 'error'}]}), lane('A'),
    lane('C', {error: 'timeout', results: [], passed: 0}),
  ])
  for (const text of ['model-A', 'Codex · high', 'model-B', '融合 C', '方案 D', '1 分 5 秒', '7,850',
    '3,210', '2 / 2 通过', '1 未通过 · 1 出错', '无法验收', '本轮未覆盖']) assert.ok(html.includes(text), text)
  assert.match(html, /输出 Token<\/th><td>0<\/td><td>未提供/)
  assert.doesNotMatch(html, /obsolete-model|unused-model|排名|费用|NaN/)
})

test('旧版、不同候选和不同执行的验收不得被标成当前执行通过', () => {
  const items = [candidate('A'), candidate('B')]
  const stale = view(items, [lane('A', {executionId: 'before'}), lane('B', {candidateId: 'replaced'})])
  assert.match(stale, /验收对应旧执行/)
  assert.match(stale, /未绑定当前候选/)
  const legacy = view(items, [lane('A')], true)
  assert.match(legacy, /旧版验收，需复测/)
  assert.doesNotMatch(stale + legacy, /2 \/ 2 通过|file-A|hash-B/)
})

test('文件选择覆盖执行与验收清单并优先验收模块，完整区块才统计行数，代码按原文转义', () => {
  const patch = '--- a/sum.mjs\n+++ b/sum.mjs\n@@ -1,1 +1,2 @@\n--- old\n+++ new\n+<script>unsafe()</script>'
  const html = view([
    candidate('A', {files: [{path: 'a.txt', status: 'added', patch: 'other'}, {path: 'sum.mjs', status: 'modified', patch}]}),
    candidate('B', {files: [{path: 'sum.mjs', status: 'added', patch, truncated: true}]}),
    candidate('C'),
  ], [lane('C'), lane('B'), lane('A')])
  assert.match(html, /a\.txt<\/option><option value="sum\.mjs" selected=""/)
  assert.match(html, /工作区 A 文件差异/)
  assert.match(html, /diff-insert">\+&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>|>other</)
  assert.equal(html.match(/diff-counts/g)?.length, 1)
  for (const text of ['+2', '−1', '预览不完整', 'file-C', '执行结束时未记录该文件的改动']) assert.ok(html.includes(text), text)
})

test('执行中、缺失时间、二进制与仅验收时出现的文件均可解释', () => {
  const pending = view([candidate('A', {status: 'running', finishedAt: null}), candidate('B', {startedAt: ''})])
  assert.match(pending, /等待上报/)
  assert.match(pending, /未记录/)
  assert.doesNotMatch(pending, /NaN/)
  const binary = view([candidate('A', {files: [{path: 'blob', status: 'added', patch: '二进制文件'}]})])
  assert.match(binary, /二进制文件/)
  assert.doesNotMatch(binary, /diff-counts/)
  const snapshotOnly = view([candidate('A')], [lane('A')])
  assert.match(snapshotOnly, /sum\.mjs/)
  assert.match(snapshotOnly, /执行结束时未记录该文件的改动/)
})
