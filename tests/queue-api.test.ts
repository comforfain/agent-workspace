import assert from 'node:assert/strict'
import {test, type TestContext} from 'node:test'
import type {AgentInfo} from '../shared/agents.ts'
import type {QueueItem} from '../web/task-queue.ts'
import {checkBinding, expectedTaskId, queueBinding, QueueMismatch, QueueRejected,
  readQueued, submitQueued} from '../web/queue-api.ts'

const projectId = '学习计划'
const requestId = '12345678-abcd-4abc-ba98-1234567890ab'
// 固定向量使用 Node createHash 依服务端规则计算，避免依赖浏览器函数自证结果。
const taskId = '2f8bf8bd-f084-8050-a008-b468ca0c92a0'
const assignments = {A: {agentId: 'writer'}, B: {agentId: 'writer', model: 'other', reasoningEffort: 'low'}}
const writer: AgentInfo = {
  id: 'writer', name: '写入', installed: true, version: '1',
  defaultModel: {model: 'main', reasoningEffort: 'medium'}, models: [{model: 'other', efforts: ['low']}],
  capabilities: {readOnly: false, write: true, cancellation: true, usage: false, streaming: false,
    resume: false, interactiveApproval: false},
}
const reviewer: AgentInfo = {...writer, id: 'reviewer', name: '点评', defaultModel: null,
  capabilities: {...writer.capabilities, readOnly: true, write: false}}
const workspace = {
  projects: [{id: projectId, name: '学习', path: 'folder'}], agents: [writer, reviewer],
  defaultAgentId: 'reviewer', sessions: [{title: 'private-session'}],
}
const binding = queueBinding(workspace, projectId, assignments)!
const item: QueueItem = {
  id: requestId, projectId, taskId, goal: '练习网页', assignments, modelA: '写入 main · medium', modelB: '写入 other · low',
  reviewer: '点评 CLI 默认', binding, pipeline: false, repair: false, status: 'starting',
}

function fake(t: TestContext) {
  const requests: {url: string; options?: RequestInit}[] = []
  let respond: () => Response = () => Response.json({})
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    requests.push({url, options})
    return respond()
  })
  return {
    requests,
    json(value: unknown, status = 200) { respond = () => Response.json(value, {status}) },
    offline() { respond = () => { throw new TypeError('断线') } },
  }
}

test('队列请求编号与工作台持久编号一致，项目参与哈希，拒绝不规范的请求编号', async () => {
  assert.equal(await expectedTaskId(projectId, requestId), taskId)
  assert.notEqual(await expectedTaskId('另一个项目', requestId), taskId)
  await assert.rejects(expectedTaskId(projectId, requestId.toUpperCase()), QueueMismatch)
})

test('绑定只包含有效项目和模型配置，发现默认型号、档位、点评能力或目录变化时停止', async t => {
  const http = fake(t)
  assert.ok(binding)
  assert.doesNotMatch(binding, /private-session/)
  const signal = new AbortController().signal
  http.json(workspace)
  await checkBinding(item, signal)
  assert.equal(http.requests[0].options?.signal, signal)
  for (const state of [
    {...workspace, projects: []},
    {...workspace, projects: [{...workspace.projects[0], path: 'moved'}]},
    {...workspace, agents: [{...writer, defaultModel: {model: 'changed'}}, reviewer]},
    {...workspace, agents: [{...writer, defaultModel: {model: 'main', reasoningEffort: 'high'}}, reviewer]},
    {...workspace, agents: [{...writer, models: [{model: 'other', efforts: ['high']}]}, reviewer]},
    {...workspace, agents: [writer, {...reviewer, defaultModel: {model: 'changed'}}]},
    {...workspace, agents: [writer, {...reviewer, installed: false}]},
    {...workspace, agents: [writer, {...reviewer, capabilities: {...reviewer.capabilities, cancellation: false}}]},
  ]) {
    http.json(state)
    await assert.rejects(checkBinding(item), QueueMismatch)
  }
  assert.equal(queueBinding(workspace, projectId, {...assignments, A: {agentId: 'reviewer'}}), undefined)
  assert.equal(queueBinding(workspace, projectId, {...assignments, A: {...assignments.A, reasoningEffort: 'low'}}), undefined)
  assert.ok(http.requests.every(({url, options}) => url === '/api/state' && !options?.body))
})

test('刷新恢复的任一模型或档位文字与实际调用不符时，只读取配置，不提交', async t => {
  const http = fake(t)
  http.json(workspace)
  for (const field of ['modelA', 'modelB', 'reviewer']) {
    await assert.rejects(checkBinding({...item, [field]: '其他型号'}), QueueMismatch)
  }
  assert.equal(http.requests.length, 3)
  assert.ok(http.requests.every(({url, options}) => url === '/api/state' && !options?.body))
})

test('一次启动只提交确认范围，首次 202 和幂等找回 200 均须匹配预期编号', async t => {
  const http = fake(t)
  await assert.rejects(submitQueued({...item, taskId: undefined}), QueueRejected)
  assert.equal(http.requests.length, 0)
  for (const full of [false, true]) {
    http.json({taskId}, full ? 200 : 202)
    await submitQueued({...item, pipeline: full, repair: full})
    const {url, options} = http.requests.at(-1)!
    assert.equal(url, '/api/projects/' + encodeURIComponent(projectId) + '/automatic')
    assert.equal(options?.method, 'POST')
    assert.ok(options?.signal instanceof AbortSignal)
    assert.deepEqual(JSON.parse(String(options?.body)), {
      requestId, goal: item.goal, assignments, confirmWorkspaces: true, confirmWrite: true,
      confirmCheck: true, confirmAdvice: true, confirmRepair: full, ...(full && {confirmPipeline: true}),
    })
  }
  assert.equal(http.requests.length, 2)
})

test('明确拒绝与结果未知分开处理，断网、回执不符、超时和服务故障都不会重发', async t => {
  const http = fake(t)
  for (const status of [400, 403, 409]) {
    http.json({message: '工作区不可用'}, status)
    await assert.rejects(submitQueued(item), (e: unknown) => e instanceof QueueRejected && e.message === '工作区不可用')
  }
  const unknown = (e: unknown) => e instanceof Error && !(e instanceof QueueRejected)
  for (const status of [200, 202, 408, 500, 503]) {
    http.json({taskId: 'wrong-id'}, status)
    await assert.rejects(submitQueued(item), unknown)
  }
  http.offline()
  await assert.rejects(submitQueued(item), unknown)
  assert.equal(http.requests.length, 9)
})

test('核对只读原任务，检查身份、授权与阶段；丢失流程、重启或续跑绝不视为已完成', async t => {
  const http = fake(t)
  const data = {id: taskId, projectId, goal: item.goal, status: 'ready', automatic: {stage: 'complete'}}
  const signal = new AbortController().signal
  for (const stage of ['stopping', 'attention', 'cancelled', 'complete']) {
    http.json({...data, automatic: {stage}})
    assert.equal(await readQueued(item, signal), stage)
  }
  assert.equal(http.requests[0].options?.signal, signal)
  for (const overrides of [
    {id: 'wrong'}, {projectId: 'other'}, {goal: 'other'}, {automatic: undefined},
    {automatic: {stage: 'complete', resuming: 'pair'}}, {automatic: {stage: 'complete', pipeline: true}},
    {automatic: {stage: 'reviewed'}}, {automatic: {stage: 'repairing'}}, {automatic: {stage: 'fusing'}},
  ]) {
    http.json({...data, ...overrides})
    await assert.rejects(readQueued(item), QueueMismatch)
  }
  http.json({...data, automatic: {stage: 'fusing', pipeline: true, repairSlots: ['B']}})
  assert.equal(await readQueued({...item, pipeline: true, repair: true}), 'fusing')
  http.json({}, 404)
  await assert.rejects(readQueued(item), (e: unknown) => e instanceof Error && !(e instanceof QueueMismatch))
  const count = http.requests.length
  await assert.rejects(readQueued({...item, taskId: 'wrong'}), QueueMismatch)
  assert.equal(http.requests.length, count)
  assert.ok(http.requests.every(({url, options}) =>
    url === '/api/tasks/' + taskId && !options?.body && options?.cache === 'no-store'))
})
