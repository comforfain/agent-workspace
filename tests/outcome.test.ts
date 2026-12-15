import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition } from '../server/competition-store.ts'
import type { AcceptanceCase, CaseResult } from '../shared/acceptance.ts'
import { markdownCases } from '../shared/markdown-cases.ts'
import { loadComponent } from './render-component.ts'

const { Outcome } = await loadComponent<typeof import('../web/outcome.tsx')>('web/outcome.tsx')
const pass: CaseResult = { status: 'passed' }
const now = '2026-12-12T10:00:00Z'

function fixture(cases: AcceptanceCase[], results: CaseResult[][], exportName = 'countTasks'): Competition {
  const candidates = results.map((_, i) => {
    const slot = String.fromCharCode(65 + i)
    return {
      id: 'candidate-' + slot, slot, kind: 'implementation' as const, path: slot, branch: slot,
      executions: [{ id: 'last-' + slot, slot, model: null, reasoningEffort: null, startedAt: now, finishedAt: now,
        status: 'succeeded' as const, nativeSessionId: null, usage: null, summary: '', error: null, commands: [], files: [] }],
    }
  })
  return {
    id: 'round', taskId: 'task', status: 'succeeded', startedAt: now, finishedAt: now, handoffRevision: null,
    model: null, reasoningEffort: null, candidates, lanes: [],
    acceptance: {
      id: 'run', suiteHash: 'suite', finishedAt: now, suite: { modulePath: 'test.mjs', exportName, cases },
      lanes: candidates.map(({ id, slot, executions }, i) => ({
        candidateId: id, slot, executionId: executions[0].id, passed: results[i].filter(r => r.status === 'passed').length,
        elapsedMs: 1, sourceHash: 'hash', results: results[i],
      })),
    },
  }
}

const render = (competition: Competition) => renderToStaticMarkup(createElement(Outcome, {competition}))
const plain = (html: string) => html.replace(/<[^>]+>/g, '')

test('全部通过时选取有代表性的任务示例，未存储输出只显示判定与独立列出的预期结果', () => {
  const html = render(fixture(markdownCases, [markdownCases.map(() => pass), markdownCases.map(() => pass)]))
  assert.equal(html.match(/<option /g)?.length, markdownCases.length)
  assert.ok(html.includes('切换验收示例'))
  assert.ok(plain(html).includes('- [ ] 设计'))
  assert.match(plain(html), /预期结果共 3 项已完成 1待办 2/)
  assert.equal(html.match(/符合预期<\/strong>/g)?.length, 2)
  assert.match(html, /未发现结果差异/)
  assert.doesNotMatch(html, /实际输出|截图|<script/)
})

test('优先展示判定有分歧的输入，保留各候选真实失败值和异常', () => {
  const cases = markdownCases.slice(0, 3)
  const actual = '{"total":9,"done":2,"open":7}'
  const competition = fixture(cases, [[pass, pass, pass], [pass, pass, {status: 'failed', actual}],
    [pass, pass, {status: 'error', error: '<script>脚本错误</script>'}]])
  const html = render(competition)
  assert.ok(html.includes('- [ ] 核对改动'))
  assert.match(plain(html), /方案 A符合预期方案 B未通过共 9 项已完成 2待办 7方案 C执行出错/)
  assert.match(html, /&lt;script&gt;脚本错误/)
  assert.doesNotMatch(html, /未发现结果差异|<script>/)
})

test('纯空白、换行、制表符、空字符串和空格有可见提示', () => {
  const html = render(fixture([markdownCases[1]], [[pass], [pass]]))
  for (const hint of ['空格', '制表符', 'CRLF', 'LF 换行', '↵']) assert.ok(html.includes(hint))
  assert.match(render(fixture([markdownCases[0]], [[pass]])), /空字符串/)
})

test('通用函数展示 JSON 参数、失败片段和布尔值，相同总分仍可见逐例差异', () => {
  const cases = [{ name: '第一项', args: [1, 2], expected: false }, { name: '第二项', args: [2, 2], expected: true }]
  const output = render(fixture(cases, [[pass, {status: 'failed', actual: 'false'}], [
    {status: 'failed', actual: '{"partial":…'}, pass]], 'equal'))
  for (const key of ['[1,2]', 'false', 'partial', '…', '数量相同']) assert.ok(output.includes(key))
  assert.doesNotMatch(output, /未发现结果差异|已完成/)
})

test('无结果、旧轮次、错误候选和过期执行均不展示为当前示例', () => {
  const competition = fixture([markdownCases[2]], [[pass], [{status: 'failed', actual: '711'}]])
  const run = competition.acceptance!
  run.lanes[1].executionId = 'old'
  const current = render(competition)
  assert.match(current, /暂无本轮结果/)
  assert.doesNotMatch(current, /711|未发现结果差异/)
  run.lanes[0].candidateId = 'another'
  assert.equal(render(competition), '')
  run.lanes[0].candidateId = competition.candidates[0].id
  run.legacy = true
  assert.equal(render(competition), '')
  assert.equal(render({ ...competition, acceptance: undefined }), '')
  assert.equal(render(fixture([markdownCases[2]], [[], []])), '')
})
