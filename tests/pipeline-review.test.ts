import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import Fastify from 'fastify'
import { registerAdvice } from '../server/advice.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Scheduler } from '../server/scheduler.ts'
import { Store } from '../server/store.ts'

test('完整协作独占手工评审入口，浏览器不能提交排版统计或省略图片授权', async t => {
  const app = Fastify()
  const store = new Store(':memory:')
  const runtime = {name: 'fixture', version: 'test', installed: true}
  const agents = nativeAgents({runtimes: {codex: runtime, antigravity: runtime},
    startRun() { return assert.fail('不应触发模型') }})
  const scheduler = new Scheduler(2)
  const advice = registerAdvice(app, {store, scheduler, agents, dataDir: 'data', desktopRoot: 'worktrees',
    isAutomating: id => id === 'running',
    async visualCapture() { return assert.fail('不应生成或发送图片') },
    async measureLayout() { return assert.fail('不应启动浏览器') },
  })
  t.after(async () => { await advice.close(); await app.close(); store.close() })

  const post = (id: string, route: string, payload: Record<string, unknown>) =>
    app.inject({method: 'POST', url: '/api/tasks/' + id + '/' + route, payload})
  for (const route of ['advice', 'preview/advice', 'preview/visual/prepare', 'preview/visual/advice',
    'preview/recommendation/prepare', 'preview/recommendation/advice']) {
    const response = await post('running', route, {})
    assert.equal(response.statusCode, 409, response.body)
    assert.match(response.json().message, /自动协作正在进行/)
  }
  const identity = {competitionId: 'round', expectedVersion: 'version'}
  const root = 'preview/recommendation/'
  assert.equal((await post('idle', root + 'layout', identity)).statusCode, 404)
  assert.equal((await post('idle', root + 'prepare', {...identity, size: 'layout'})).statusCode, 400)
  for (const body of [{layout: true}, {layouts: {}}, {confirmCode: true, token: 'fake'}, {confirmImages: true, token: 'fake'}]) {
    assert.equal((await post('idle', root + 'advice', {...identity, ...body})).statusCode, 400)
  }

  const run = new AbortController()
  await assert.rejects(advice.recommendLayout('running', 'round', 'version', run), {statusCode: 404})
  assert.equal(getEventListeners(run.signal, 'abort').length, 0)
  assert.equal(run.signal.aborted, false)
  run.abort(new Error('任务已停止'))
  await assert.rejects(advice.recommendLayout('running', 'round', 'version', run), /任务已停止/)
  assert.equal(scheduler.busy, false)
})
