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

test('聊天每轮独立选模型，续聊沿用各自线程，错误设置在执行前拦截', async t => {
  const db = new Store(':memory:')
  const calls: Array<Parameters<typeof startCodexRun>[0]> = []
  const runtime = {name: 'fixture', installed: true, version: '0'}
  const codexModel = {model: 'base', reasoningEffort: 'high'}
  const agents = nativeAgents({
    runtimes: {codex: runtime, antigravity: runtime}, codexModel,
    models: [{model: 'base', efforts: ['high', 'low']}, {model: 'other', efforts: ['low']}],
    startWrite: () => assert.fail('聊天不能写文件'),
    startRun(input) {
      calls.push(input)
      if (!input.nativeSessionId) input.onSessionId('thread-' + calls.length)
      return {done: Promise.resolve({ok: true, cancelled: false}), cancel() {}}
    },
  })
  const app = await createApp({store: db, defaultProjectPath: process.cwd(), agents})
  t.after(async () => { await app.close(); db.close() })
  const post = (url: string, payload: Record<string, unknown>) => app.inject({method: 'POST', url, payload})
  const state = (await app.inject('/api/state')).json()
  assert.equal(state.canChooseChatModel, true)
  const projectId = state.projects[0].id
  const chosen = {agentId: 'codex', model: 'other', reasoningEffort: 'low'}
  assert.equal((await post('/api/sessions', {projectId, slot: 'A', assignment: chosen})).statusCode, 400)
  const create = async (slot: string) => (await post('/api/sessions', {projectId, slot})).json().id
  const a = await create('A')
  const b = await create('B')
  const send = (id: string, assignment?: unknown) => post('/api/sessions/' + id + '/messages', {text: '请介绍项目', assignment})
  for (const invalid of [null, [], {}, {agentId: 'codex', reasoningEffort: 'low'}, {...chosen, model: 'unknown'},
    {...chosen, reasoningEffort: 'high'}, {...chosen, nativeSessionId: 'another'}, {...chosen, mode: 'write'}]) {
    assert.equal((await send(a, invalid)).statusCode, 400)
  }
  assert.equal((await send(a, {agentId: 'antigravity'})).statusCode, 409)
  assert.deepEqual(db.listEvents(a), [])
  assert.equal(calls.length, 0)
  assert.equal((await send(a, chosen)).statusCode, 202)
  assert.equal((await send(b)).statusCode, 202)
  assert.equal((await send(a, {...chosen, model: 'base'})).statusCode, 202)
  assert.equal((await send(b, {agentId: 'codex', model: 'other'})).statusCode, 202)
  assert.equal((await send(a, {agentId: 'codex'})).statusCode, 202)
  assert.deepEqual(calls.map(call => [call.nativeSessionId, call.codexModel]), [
    [null, {model: 'other', reasoningEffort: 'low'}],
    [null, codexModel],
    ['thread-1', {model: 'base', reasoningEffort: 'low'}],
    ['thread-2', {model: 'other'}],
    ['thread-1', codexModel],
  ])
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
  const exit = await fetch(address + '/api/workspace/exit', {method:'POST',
    headers: {origin:address, 'Content-Type':'application/json'}, body: JSON.stringify({confirm:true})})
  assert.equal(exit.status,409)
  assert.match((await exit.json()).error, /正在/)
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
