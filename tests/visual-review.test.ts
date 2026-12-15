import assert from 'node:assert/strict'
import test from 'node:test'
import { VisualReviews } from '../server/visual-review.ts'
import type { PreviewSource } from '../shared/preview.ts'

const task = {taskId: 't1', competitionId: 'r1', version: 'v1', goal: '阅读计划', model: 'fixture'}
const pages: PreviewSource[] = ['A', 'B'].map(slot => ({
  slot, candidateId: slot, executionId: slot, snapshotHash: slot, entry: 'index.html',
  html: '<h1>' + slot + '</h1>', styles: {}, images: {},
}))
const signal = new AbortController().signal
const images = () => [Buffer.from('A'), Buffer.from('B')]

test('重新截图、过期、任务或模型变化时不能发出此前核对的图片', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1000})
  const input = images()
  const reviews = new VisualReviews(async () => input)
  t.after(() => reviews.close())
  const old = await reviews.prepare(task, 'phone', pages, signal)
  const current = await reviews.prepare(task, 'desktop', pages, signal)
  assert.throws(() => reviews.take(old.token, task), /过期/)
  for (const field of Object.keys(task)) {
    assert.throws(() => reviews.take(current.token, {...task, [field]: 'changed'}), /变化/)
  }
  input[0].fill(0)
  assert.deepEqual(reviews.take(current.token, task).images, images())
  const last = await reviews.prepare(task, 'phone', pages, signal)
  t.mock.timers.tick(180_000)
  assert.throws(() => reviews.take(last.token, task), /过期/)
})

test('拒绝顺序不符、并发或不完整的截图，取消后可以重新准备', async t => {
  const first = Promise.withResolvers<Buffer[]>()
  let count = 0
  const reviews = new VisualReviews(async () => {
    count++
    if (count === 1) return first.promise
    return count === 2 ? [Buffer.from('A')] : images()
  })
  t.after(() => reviews.close())
  await assert.rejects(reviews.prepare(task, 'phone', [...pages].reverse(), signal), /变化/)
  assert.equal(count, 0)
  const controller = new AbortController()
  const pending = reviews.prepare(task, 'phone', pages, controller.signal)
  await assert.rejects(reviews.prepare(task, 'phone', pages, signal), /稍后再试/)
  controller.abort()
  first.resolve(images())
  await assert.rejects(pending, {name: 'AbortError'})
  await assert.rejects(reviews.prepare(task, 'phone', pages, signal), /完整/)
  const result = await reviews.prepare(task, 'desktop', pages, signal)
  assert.equal(reviews.take(result.token, task).size, 'desktop')
})

test('临时截图最多保留四个任务，服务关闭后原凭证全部失效', async () => {
  const reviews = new VisualReviews(async () => images())
  const cases: {identity: typeof task; token: string}[] = []
  for (let i = 0; i < 5; i++) {
    const identity = {...task, taskId: String(i)}
    const {token} = await reviews.prepare(identity, 'phone', pages, signal)
    cases.push({identity, token})
  }
  assert.throws(() => reviews.take(cases[0].token, cases[0].identity), /过期/)
  assert.ok(reviews.take(cases[1].token, cases[1].identity))
  reviews.close()
  assert.throws(() => reviews.take(cases[4].token, cases[4].identity), /过期/)
})
