import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createApp } from '../server/app.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import type { startCodexRun } from '../server/native.ts'
import type { AgentInfo } from '../shared/agents.ts'

test('试用 Worker 首次加载与缓存重验均可编译 WASM，主页面及其他资源维持原有策略', async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), 'aw-worker-'))
  const db = new Store(':memory:')
  const runtime = {name: 'test', installed: false, version: ''}
  const agents = nativeAgents({runtimes: {codex: runtime, antigravity: runtime}, models: []})
  await mkdir(join(tmp.path, 'assets'))
  const worker = '/assets/trial-worker-Ab_19-x.js'
  for (const file of [worker, '/assets/index-a.js', '/index.html']) await writeFile(join(tmp.path, file), 'test')
  const app = await createApp({store: db, defaultProjectPath: process.cwd(), agents, staticRoot: tmp.path})
  try {
    const first = await app.inject(worker)
    const policy = 'content-security-policy'
    assert.equal(first.statusCode, 200)
    assert.match(String(first.headers[policy]), /script-src 'wasm-unsafe-eval'/)
    assert.doesNotMatch(String(first.headers[policy]), /'unsafe-eval'|'unsafe-inline'/)
    const next = await app.inject({url: worker, headers: {'if-none-match': String(first.headers.etag)}})
    assert.equal(next.statusCode, 304)
    assert.equal(next.headers[policy], first.headers[policy])
    for (const url of ['/', '/assets/index-a.js', '/assets/trial-worker-missing.js', '/api/state']) {
      assert.doesNotMatch(String((await app.inject(url)).headers[policy]), /wasm-unsafe-eval/)
    }
  } finally { await app.close(); db.close() }
})

test('API、实时推送和 SQLite 共同保持两个会话的执行状态', { timeout: 12000 }, async (t) => {
  const db = new Store(':memory:')
  const cwd = await realpath(process.cwd())
  const calls: Array<Parameters<typeof startCodexRun>[0]> = []
  const pending: Array<(result: {ok: boolean; cancelled: boolean}) => void> = []
  const runtime = { name: 'test fixture', installed: true, version: '0' }
  const codexModel = { model: 'test-model', reasoningEffort: 'low' }
  const models = [{ model: codexModel.model, efforts: ['low', 'high'] }]
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime }, codexModel, models,
    startRun(input) {
      calls.push(input)
      const deferred = Promise.withResolvers<{ok: boolean; cancelled: boolean}>()
      pending.push(deferred.resolve)
      return { done: deferred.promise, cancel: () => deferred.resolve({ ok: false, cancelled: true }) }
    }
  })
  const app = await createApp({ store: db, defaultProjectPath: cwd, agents })
  t.after(async () => { await app.close(); db.close() })
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const socket = new WebSocket(address.replace('http:', 'ws:') + '/api/events', { origin: address })
  const frames: Array<{type: string; event?: {text: string}}> = []
  socket.on('message', data => frames.push(JSON.parse(data.toString())))
  await once(socket, 'open')
  const api = (route: string, body?: unknown) => fetch(address + '/api' + route, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  })
  const state = await (await api('/state')).json() as { agents: AgentInfo[]; defaultAgentId: string; projects: { id: string }[] }
  assert.equal(state.defaultAgentId, 'codex')
  assert.ok(!Object.hasOwn(state, 'codexModel') && !Object.hasOwn(state, 'runtimes'))
  const codex = state.agents.find(agent => agent.id === 'codex')
  const detected = state.agents.find(agent => agent.id === 'antigravity')
  assert.ok(codex?.installed && detected?.installed)
  assert.deepEqual(codex.defaultModel, codexModel)
  assert.deepEqual(codex.models, models)
  assert.ok(codex.capabilities.readOnly && codex.capabilities.write && codex.capabilities.resume)
  assert.equal(detected.version, runtime.version)
  assert.equal(detected.capabilities.readOnly, false)
  assert.equal(detected.capabilities.write, false)
  assert.equal(detected.capabilities.resume, false)
  const { projects } = state
  const blocked = await api('/sessions', { projectId: projects[0].id, slot: 'A', agentId: 'antigravity' })
  assert.equal(blocked.status, 409)
  assert.equal(db.listSessions().length, 0)
  const create = async (slot: 'A'|'B') => (await api('/sessions', { projectId: projects[0].id, slot })).json()
  const a = await create('A')
  const b = await create('B')
  const post = (id: string, text: string) => api('/sessions/' + id + '/messages', { text })
  const rejected = await api('/sessions/' + a.id + '/messages', { text: '不应执行', agentId: 'antigravity' })
  assert.equal(rejected.status, 409)
  for (const override of [{ model: 'unknown-model' }, { reasoningEffort: 'unknown-effort' }, { nativeSessionId: 'other-thread' }]) {
    const response = await api('/sessions/' + a.id + '/messages', { text: '不应覆盖会话配置', ...override })
    assert.equal(response.status, 400)
  }
  assert.equal(calls.length, 0)
  assert.deepEqual(db.listEvents(a.id), [])
  // 两个合法请求仍能并发，拒绝的请求没有消耗名额或占用会话。
  assert.equal((await post(a.id, 'first')).status, 202)
  assert.equal((await post(a.id, 'duplicate')).status, 409)
  assert.equal((await post(b.id, 'second')).status, 202)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].cwd, cwd)
  assert.deepEqual(calls[0].codexModel, codexModel)
  calls[0].onSessionId('test-thread-a')
  calls[0].onEvent({kind: 'assistant', text: 'A 的第一轮回复'})
  pending[0]({ ok: true, cancelled: false })
  assert.equal((await api('/sessions/' + b.id + '/cancel', {})).status, 200)
  const after = await (await api('/sessions/' + b.id)).json()
  assert.equal(after.session.status, 'cancelled')
  assert.equal(after.events.some((event: {text: string}) => event.text.includes('A 的')), false)
  assert.equal((await api('/sessions/' + a.id + '/messages', { text: '禁止跨运行时续接', agentId: 'antigravity' })).status, 409)
  assert.equal(calls.length, 2)
  assert.equal((await post(a.id, 'follow up')).status, 202)
  assert.equal(calls[2].nativeSessionId, 'test-thread-a')
  assert.deepEqual(calls[2].codexModel, codexModel)
  pending[2]({ ok: true, cancelled: false })
  const history = await (await api('/sessions/' + a.id)).json()
  assert.equal(history.session.status, 'succeeded')
  assert.equal(history.events.filter((event: {kind: string}) => event.kind === 'user').length, 2)
  assert.ok(frames.some(frame => frame.type === 'event' && frame.event?.text === 'A 的第一轮回复'))
  assert.equal((await api('/projects', {path: 'relative-path'})).status, 400)
  assert.equal((await fetch(address + '/api/state', { headers: {origin: 'https://example.invalid'} })).status, 403)
  assert.equal((await fetch(address + '/api/sessions', {method: 'POST', body: 'other'})).status, 415)
  socket.close()
  await once(socket, 'close')
})
