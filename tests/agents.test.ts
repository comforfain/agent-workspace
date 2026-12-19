import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentRegistry, type AgentAdapter, type AgentRequest } from '../server/agents.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { AgentInfo } from '../shared/agents.ts'

const runtime = { name: 'fixture', version: '1.0', installed: true }
const runtimes = { codex: runtime, antigravity: runtime }
const chat = { mode: 'readOnly' as const, cwd: 'fixture', prompt: 'fixture', nativeSessionId: 'prior',
  onSessionId() {}, onEvent() {} }
const write: AgentRequest = { mode: 'write', cwd: 'fixture', prompt: 'fixture',
  onSessionId() {}, onEvent() {}, onUsage() {}, onCommand() {} }

test('账号明确拒绝后，旧选择、默认值、审查和之前绑定的型号都不能再次启动', async () => {
  const model = 'test-sol'
  const error = "The '" + model + "' model is not supported when using Codex with a ChatGPT account."
  let calls = 0
  const agents = nativeAgents({runtimes, codexModel:{model}, models:[model,'other'].map(model => ({model,efforts:['low']})),
    startWrite() {
      calls++
      return {done:Promise.resolve({ok:false, cancelled:false, error}), cancel() {}}
    }})
  const choice = {agentId:'codex',model}
  const original = agents.write(choice)
  agents.noteRefusal(original, error, Date.now() - 25 * 3600000)
  assert.equal(agents.list()[0].models.length,2)
  const result = await agents.start(original,write).done
  assert.match(result.error!,/账号用不了 test-sol/)
  assert.deepEqual(agents.list()[0].models.map(m => m.model),['other'])
  assert.deepEqual(agents.list()[0].unavailableModels,[model])
  for (const run of [() => agents.write(choice), () => agents.chat(null), () => agents.start(original,write),
    () => agents.write(undefined), () => agents.review(choice), () => agents.chat('prior',choice)]) assert.throws(run,{statusCode:409})
  assert.equal(agents.write({agentId:'codex',model:'other'}).model,'other')
  assert.equal(agents.chat('prior',{agentId:'codex',model:'other'}).model,'other')
  assert.equal(calls,1)
})

test('取消、临时出错或重连成功都不改变模型目录', async () => {
  const model = 'test-sol'
  const error = "The '" + model + "' model is not supported when using Codex with a ChatGPT account."
  for (const result of [{ok:false,cancelled:true,error},{ok:true,cancelled:false,error},
    {ok:false,cancelled:false,error:JSON.stringify({status:429,message:error})}]) {
    const agents = nativeAgents({runtimes,codexModel:{model},models:[{model,efforts:[]}],
      startWrite: () => ({done:Promise.resolve(result),cancel() {}})})
    await agents.start(agents.write(undefined),write).done
    assert.equal(agents.list()[0].unavailableModels,undefined)
    assert.equal(agents.chat(null).model,model)
  }
})

test('工作台默认设置与本次手选模型互不污染，指定型号时不借用旧档位', () => {
  const model = { model: 'base', reasoningEffort: 'high' }
  const agents = nativeAgents({ runtimes, codexModel: model, models: [{ model: 'small', efforts: ['low'] }] })
  const defaults = { agentId: 'codex', ...model }
  const chosen = { agentId: 'codex', model: 'small' }
  assert.deepEqual(agents.write(undefined), defaults)
  assert.deepEqual(agents.write(chosen), { ...chosen, reasoningEffort: null })
  assert.deepEqual(agents.write({ ...chosen, reasoningEffort: 'low' }), { ...chosen, reasoningEffort: 'low' })
  assert.deepEqual(agents.chat('prior'), defaults)
  for (const bad of [null, [], {}, { agentId: 'unknown' }, { ...chosen, reasoningEffort: 'high' },
    { ...chosen, cwd: 'other' }, { agentId: 'codex', reasoningEffort: 'low' }]) {
    assert.throws(() => agents.write(bad), { statusCode: 400 })
  }
  assert.throws(() => agents.assignments(['A', 'B'], { A: chosen, B: chosen, C: chosen }), { statusCode: 400 })
})

test('缺少本机 CLI 或只有版本探测时，即使直接调用注册表也不启动执行', () => {
  const agents = nativeAgents({
    runtimes: { codex: { ...runtime, installed: false }, antigravity: runtime },
    startRun: () => assert.fail('不应启动 CLI'), startWrite: () => assert.fail('不应启动 CLI'),
  })
  for (const item of agents.list()) {
    assert.equal(item.capabilities.readOnly, false)
    assert.equal(item.capabilities.write, false)
    assert.throws(() => agents.start({ agentId: item.id, model: null, reasoningEffort: null }, write), { statusCode: 409 })
  }
  assert.throws(() => agents.chat(null), { statusCode: 409 })
})

test('不同适配器独立分派并保留取消句柄，禁止跨引擎续接历史会话', async () => {
  const info: AgentInfo = nativeAgents({ runtimes }).list()[0]
  const calls: string[] = []
  const fixture = (id: string): AgentAdapter => ({
    info: { ...info, id, defaultModel: { model: id + '-base' } },
    start(input, config) {
      calls.push([id, input.mode, config?.model].join('/'))
      const { promise, resolve } = Promise.withResolvers<{ ok: boolean; cancelled: boolean }>()
      return { done: promise, cancel: () => resolve({ ok: false, cancelled: true }) }
    },
  })
  const first = fixture('first')
  const second = fixture('second')
  const registry = new AgentRegistry('first', [first, second])
  const pair = registry.assignments(['A','B'], { A: { agentId: 'first' }, B: { agentId: 'second' } })
  assert.throws(() => registry.chat('prior', {agentId: 'second'}), { statusCode: 409 })
  assert.throws(() => registry.start(pair.get('B')!, chat), { statusCode: 409 })
  const handles = [...pair.values()].map(binding => registry.start(binding, write))
  assert.deepEqual(calls, ['first/write/first-base', 'second/write/second-base'])
  for (const handle of handles) {
    handle.cancel()
    assert.equal((await handle.done).cancelled, true)
  }
  assert.throws(() => new AgentRegistry('first', [first, first]), /重复/)
  assert.throws(() => new AgentRegistry('missing', [first]), /默认/)
})

test('缺少续接能力时允许新会话，旧线程不能静默改为新会话', () => {
  const info = nativeAgents({ runtimes }).list()[0]
  info.capabilities.resume = false
  const registry = new AgentRegistry(info.id, [{ info, start: () => assert.fail('不应创建新线程') }])
  assert.equal(registry.chat(null).agentId, 'codex')
  assert.throws(() => registry.chat('prior'), { statusCode: 409 })
  assert.throws(() => registry.chat('prior', {agentId: info.id}), { statusCode: 409 })
  assert.throws(() => registry.start(registry.chat(null), chat), { statusCode: 409 })
})

test('图片仅交给声明支持图片的新只读会话，普通消息与续接不能指定附件', async () => {
  const images = [Buffer.from('A'), Buffer.from('B')]
  const requests: (readonly Buffer[] | undefined)[] = []
  const agents = nativeAgents({runtimes, startRun(input) {
    requests.push(input.images)
    return {done: Promise.resolve({ok: true, cancelled: false}), cancel() {}}
  }})
  assert.ok(agents.list()[0].capabilities.imageInput)
  assert.ok(!agents.list()[1].capabilities.imageInput)
  const binding = agents.chat(null)
  const request = {...chat, nativeSessionId: null, images}
  assert.ok((await agents.start(binding, request).done).ok)
  assert.equal(requests[0], images)
  const trio = [...images, Buffer.from('C')]
  assert.ok((await agents.start(binding, {...request, images: trio}).done).ok)
  assert.equal(requests[1], trio)
  for (const input of [{images}, {imagePaths: ['../local.png']}, {attachments: []}]) {
    assert.throws(() => agents.checkChatRequest(input), {statusCode: 400})
  }
  assert.throws(() => agents.start(binding, {...chat, images}), {statusCode: 409})
  for (const invalid of [[], [images[0]], [...trio, Buffer.from('D')], [...images, Buffer.alloc(0)],
    [...images, 'local.png'] as unknown as Buffer[], new Array<Buffer>(3)]) {
    assert.throws(() => agents.start(binding, {...request, images: invalid}), {statusCode: 400})
  }
  agents.list()[0].capabilities.imageInput = false
  assert.throws(() => agents.start(binding, request), {statusCode: 409})
  assert.equal(requests.length, 2)
})
