import assert from 'node:assert/strict'
import test from 'node:test'
import { requestWebReview } from '../web/web-review-request.ts'

const target = {competitionId:'round', expectedVersion:'version'}
const screenshots = {...target, confirmImages:true, token:'private-token'}
const requests = [
  {kind:'code', endpoint:'advice', body:{...target, confirm:true}, label:'代码点评'},
  {kind:'visual', endpoint:'visual/advice', body:screenshots, label:'视觉评审'},
  {kind:'recommendation', endpoint:'recommendation/advice', body:{...screenshots, confirmCode:true}, label:'综合推荐'},
] as const

for (const {kind, endpoint, body, label} of requests) {
  test(label + '断线后提示核对已有结果，不重发请求或自动刷新预览', async t => {
    const {signal} = new AbortController()
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('Failed to fetch private-token')
    })
    await assert.rejects(requestWebReview('a/b', kind, body, signal), (error:unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.includes('没收到' + label))
      assert.match(error.message, /可能已保留结果.*刷新图标「重新读取」.*清空试用操作.*不消耗额度.*再次确认评审会使用 AI 额度/)
      assert.doesNotMatch(error.message, /private-token|Failed to fetch|重试/)
      if (kind === 'recommendation') assert.match(error.message, /查看原始三版.*对比三版网页/)
      else {
        assert.match(error.message, /「网页预览」/)
        assert.doesNotMatch(error.message, /三版/)
      }
      return true
    })
    assert.equal(fetch.mock.callCount(), 1)
    const [url, init] = fetch.mock.calls[0].arguments
    assert.equal(url, '/api/tasks/a%2Fb/preview/' + endpoint)
    assert.equal(init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(init?.body)), body)
    assert.equal(init?.signal, signal)
  })
}

test('回包不完整也先提示核对，主动停止或服务端已解释原因时保留原错误', async t => {
  const controller = new AbortController()
  const read = () => requestWebReview('task', 'visual', screenshots, controller.signal)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{"advice":'))
  await assert.rejects(read(), /没收到视觉评审.*重新读取/)
  fetch.mock.mockImplementation(async () => Response.json({}))
  await assert.rejects(read(), /没收到视觉评审.*重新读取/)
  fetch.mock.mockImplementation(async () => Response.json({message:'版本已变化'}, {status:409}))
  await assert.rejects(read(), {message:'版本已变化', status:409})
  fetch.mock.mockImplementation(async () => {
    controller.abort()
    throw controller.signal.reason
  })
  await assert.rejects(read(), {name:'AbortError'})
  assert.equal(fetch.mock.callCount(), 4)
})

test('成功收到的评审原样交给界面核对版本和展示', async t => {
  const advice = {runId:'version', choice:'B', model:null, reason:'层级清晰', caution:'请试用'}
  t.mock.method(globalThis, 'fetch', async () => Response.json({advice}))
  assert.deepEqual(await requestWebReview('task', 'code', requests[0].body, new AbortController().signal), {advice})
})
