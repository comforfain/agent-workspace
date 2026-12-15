import test from 'node:test'
import assert from 'node:assert/strict'
import type { PreviewSource } from '../shared/preview.ts'
import { parseRecommendation } from '../server/recommendation.ts'
import { VisualReviews } from '../server/visual-review.ts'

const comparison = ['A', 'B', 'C'].map(slot => ({slot, visual: ' 界面可读 ', code: '需要核对交互'}))
const response = {choice: 'A', reason: '方便添加', caution: '标题换行', comparison}
const parse = (body: unknown) => parseRecommendation(JSON.stringify(body), 'version', 'reviewer', 'phone')

test('综合推荐按方案编号对应三条意见，允许没有明确优胜者', () => {
  for (const choice of ['A', 'B', 'C', null]) {
    const result = parse({...response, choice, comparison: comparison.toReversed()})
    assert.deepEqual(result, {...response, choice, comparison: comparison.map(row => ({...row, visual: '界面可读'})),
      runId: 'version', model: 'reviewer', size: 'phone'})
  }
})

test('无效、越界、重复、缺失或附带额外操作的推荐整份丢弃', () => {
  const [a, b, c] = comparison
  const invalid = [null, '错误', {choice: ''}, {choice: 'D'}, {reason: '  '}, {caution: 1}, {merge: true},
    {comparison: []}, {comparison: [a, b, b]}, {comparison: [a, b, null]}, {comparison: [a, b, {...c, visual: ''}]},
    {comparison: [a, b, {...c, code: 'x'.repeat(501)}]}, {comparison: [a, b, {...c, action: 'approve'}]}]
  for (const item of invalid) assert.throws(() => parse(item && typeof item === 'object' ? {...response, ...item} : item), {statusCode: 502})
  assert.throws(() => parseRecommendation('代码片段', 'version', null, 'phone'), {statusCode: 502})
})

test('综合推荐的截图凭证与两版视觉点评、变更材料及图片顺序隔离', async t => {
  const task = {taskId: 'task', competitionId: 'round', version: 'version', goal: '学习计划', model: 'fixture'}
  const identity = {...task, purpose: 'recommendation' as const}
  const pages: PreviewSource[] = ['A', 'B', 'C'].map(slot => ({slot, candidateId: slot, executionId: slot,
    entry: 'index.html', html: '<h1>' + slot + '</h1>', snapshotHash: slot, images: {}, styles: {}}))
  const signal = new AbortController().signal
  const reviews = new VisualReviews(async items => items.map(item => Buffer.from(item.slot)))
  t.after(() => reviews.close())
  await assert.rejects(reviews.prepare(identity, 'phone', pages, signal), {statusCode: 409})
  await assert.rejects(reviews.prepare(identity, 'phone', pages.toReversed(), signal, 'hash'), {statusCode: 409})
  await assert.rejects(reviews.prepare(task, 'phone', pages, signal, 'hash'), {statusCode: 409})
  const ready = await reviews.prepare(identity, 'phone', pages, signal, 'hash')
  assert.throws(() => reviews.take(ready.token, task), {statusCode: 409})
  const packet = reviews.take(ready.token, identity)
  assert.equal(packet.materialHash, 'hash')
  assert.deepEqual(packet.images.map(b => b.toString()), ['A', 'B', 'C'])
  assert.throws(() => reviews.take(ready.token, identity), {statusCode: 409})
})
