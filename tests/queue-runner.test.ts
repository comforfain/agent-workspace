import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate} from 'node:timers/promises'
import {createQueueRunner} from '../web/queue-runner.ts'
import {QueueMismatch, QueueRejected} from '../web/queue-api.ts'
import {queueCalls, queueSummary, restoreQueue, type QueueItem, type QueueState} from '../web/task-queue.ts'
import type {AutomaticStage} from '../shared/automatic.ts'
import {restoreBook} from '../web/task-notices.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const make = (n: number): QueueItem => ({
  id: id(n), projectId: 'project', goal: '任务 ' + n, modelA: 'model A', modelB: 'model B', reviewer: 'review',
  assignments: {A: {agentId: 'codex'}, B: {agentId: 'codex', model: 'B'}}, binding: 'config',
  pipeline: n === 2, repair: n === 3, status: 'waiting',
})
function setup() {
  const sent: QueueItem[] = []
  const reports: QueueState[] = []
  let stage: AutomaticStage = 'implementing'
  let raw = ''
  const storage = {getItem: () => raw, setItem: (_: string, value: string) => { raw = value }}
  const io = {
    expectedTaskId: async (_: string, request: string) => request.replace('-4000-', '-8000-'),
    checkBinding: async (_: QueueItem): Promise<void> => {},
    submitQueued: async (item: QueueItem) => {sent.push(item)},
    readQueued: async (_: QueueItem) => stage,
  }
  const init = () => createQueueRunner({io, storage})
  const runner = init()
  runner.setReporter(value => {if (value) reports.push(value)})
  const items = () => runner.snapshot().items
  const status = () => items().map(item => item.status)
  const change = (value: AutomaticStage) => {stage = value}
  return {items, status, change, io, runner, sent, reports, init, saved: () => raw}
}

test('仅在确认后提交，顺序和每项设置独立，连续点击、重复刷新只产生一次启动和一次总结', async () => {
  const {runner, sent, reports, change, status, items} = setup()
  const plan = make(1)
  runner.add(plan)
  plan.goal = '后改的草稿'
  runner.add(make(2))
  runner.add(make(3))
  runner.move(id(2), -1)
  runner.remove(id(3))
  assert.deepEqual(items().map(item => item.goal), ['任务 2', '任务 1'])
  assert.deepEqual(items().map(queueCalls), [6, 3])
  assert.equal(queueCalls(make(3)), 5)
  assert.equal(queueCalls({...make(3), pipeline: true}), 8)
  await runner.poll()
  assert.equal(sent.length, 0)
  runner.start()
  runner.start()
  runner.move(id(1), -1)
  runner.remove(id(2))
  assert.equal(runner.add(make(4)), false)
  await setImmediate()
  assert.deepEqual(sent.map(item => item.id), [id(2)])
  assert.deepEqual(status(), ['active','waiting'])
  change('stopping')
  await runner.poll()
  assert.equal(sent.length, 1)
  change('complete')
  await Promise.all([runner.poll(), runner.poll()])
  await setImmediate()
  assert.deepEqual(sent.map(item => item.id), [id(2), id(1)])
  assert.deepEqual(status(), ['complete','complete'])
  assert.equal(reports.length, 1)
  assert.equal(queueSummary(reports[0]), '2 项完成')
  assert.equal(runner.snapshot().mode, 'done')
  runner.clear()
  assert.equal(items().length, 0)
})

test('预检时暂停撤销本次授权，即使用户已再次确认，过期预检也不能提交', async () => {
  const {runner, sent, io} = setup()
  const gate = Promise.withResolvers<void>()
  io.checkBinding = async () => gate.promise
  runner.add(make(1))
  runner.start()
  await setImmediate()
  runner.pause()
  runner.start()
  await setImmediate()
  gate.resolve()
  await setImmediate()
  assert.equal(sent.length, 1)
})

test('提交期间暂停不停止当前任务，不启动下一项', async () => {
  const {runner, io, status, sent, change} = setup()
  const gate = Promise.withResolvers<void>()
  io.submitQueued = async item => {sent.push(item); await gate.promise}
  runner.add(make(1))
  runner.add(make(2))
  runner.start()
  await setImmediate()
  assert.deepEqual(status(), ['starting', 'waiting'])
  runner.pause()
  runner.start()
  gate.resolve()
  await setImmediate()
  change('complete')
  await runner.poll()
  assert.equal(sent.length, 1)
  assert.deepEqual(status(), ['complete','waiting'])
  assert.equal(runner.snapshot().mode, 'paused')
  runner.start()
  await setImmediate()
  assert.equal(sent.length, 2)
})

test('配置变化和明确拒绝暂停，不自动请求，用户可调整等待项', async () => {
  const {runner, io, sent, status} = setup()
  runner.add(make(1))
  runner.add(make(2))
  io.checkBinding = async () => {throw new QueueMismatch('配置已改变')}
  runner.start()
  await setImmediate()
  assert.equal(sent.length, 0)
  assert.equal(runner.snapshot().message, '配置已改变')
  io.checkBinding = async () => {}
  io.submitQueued = async item => {sent.push(item);throw new QueueRejected('工作区忙')}
  runner.start()
  await setImmediate()
  assert.deepEqual(status(), ['waiting','waiting'])
  assert.equal(runner.snapshot().message, '工作区忙')
  await runner.poll()
  assert.equal(sent.length, 1)
  runner.remove(id(1))
  assert.deepEqual(status(), ['waiting'])
})

test('回执丢失只能按原号只读核对，刷新不能恢复扣费许可', async () => {
  const {runner, sent, io, init, saved, change} = setup()
  const gate = Promise.withResolvers<void>()
  io.submitQueued = async item => {sent.push(item); await gate.promise}
  runner.add(make(1))
  runner.add(make(2))
  runner.start()
  await setImmediate()
  const reload = init()
  assert.equal(reload.snapshot().mode, 'paused')
  assert.equal(reload.snapshot().items[0].status, 'uncertain')
  gate.reject(new Error('丢失回执'))
  await setImmediate()
  assert.equal(runner.snapshot().items[0].status, 'uncertain')
  assert.ok(saved().includes(sent[0].taskId!))
  reload.start()
  await reload.poll()
  assert.equal(reload.snapshot().items[0].status, 'uncertain')
  change('complete')
  await reload.check()
  assert.equal(reload.snapshot().items[0].status, 'complete')
  assert.equal(reload.snapshot().mode, 'paused')
  assert.equal(sent.length, 1)
})

test('原队列成功、异常或停止时，刷新后都不自动提交剩余需求', async () => {
  for (const result of ['complete','attention','cancelled'] as const) {
    const {runner, init, change, sent} = setup()
    runner.add(make(1))
    runner.add(make(2))
    runner.start()
    await setImmediate()
    const fresh = init()
    change(result)
    await fresh.poll()
    assert.equal(fresh.snapshot().mode, 'paused')
    assert.equal(fresh.snapshot().items[0].status, result)
    assert.equal(sent.length, 1)
    if (result !== 'complete') {
      await runner.poll()
      assert.equal(runner.snapshot().mode, 'paused')
      assert.equal(sent.length, 1)
    }
  }
})

test('断线和不匹配不会放行，手动结束排队后迟到回执无效', async () => {
  const {runner, io, sent, items} = setup()
  runner.add(make(1))
  runner.add(make(2))
  runner.start()
  await setImmediate()
  io.readQueued = async () => { throw new QueueMismatch('状态丢失') }
  await runner.poll()
  assert.equal(runner.snapshot().mode, 'paused')
  const gate = Promise.withResolvers<AutomaticStage>()
  io.readQueued = () => gate.promise
  const check = runner.check()
  runner.abandon()
  gate.resolve('complete')
  await check
  assert.deepEqual(items(), [])
  assert.equal(sent.length, 1)
})

test('断线后核对成功移除过时提醒，当前任务继续，后续仍需重新确认', async () => {
  const {runner, io, sent, status, change} = setup()
  const notes: (string | undefined)[] = []
  runner.setReporter(value => notes.push(value && queueSummary(value)))
  runner.add(make(1))
  runner.add(make(2))
  runner.start()
  await setImmediate()
  const read = io.readQueued
  io.readQueued = async () => { throw new Error('断线') }
  await runner.poll()
  assert.match(notes.at(-1)!, /1 项待核对/)
  io.readQueued = read
  await runner.check()
  assert.equal(notes.at(-1), undefined)
  assert.deepEqual(status(), ['active', 'waiting'])
  change('complete')
  await runner.poll()
  assert.equal(runner.snapshot().mode, 'paused')
  assert.equal(sent.length, 1)
  assert.equal(notes.at(-1), '1 项完成 · 1 项待执行')
})

test('无效存储和伪造的多项在跑不会恢复，汇总通知只能作为历史结果恢复', () => {
  const parse = (...items: QueueItem[]) => restoreQueue(JSON.stringify({mode: 'running',items}))
  const active: QueueItem = {...make(1),taskId:id(5),status:'active'}
  assert.equal(parse(make(1)).mode, 'paused')
  assert.deepEqual(parse(active,{...active,id:id(2)}).items, [])
  assert.deepEqual(parse(make(1),active).items, [])
  assert.deepEqual(parse({...make(1),goal:' '}).items, [])
  const summary = {taskId:'task-queue',projectId:'project',kind:'queue',runId:'done',title:'2 项完成',result:'complete',at:100,read:false}
  assert.deepEqual(restoreBook(JSON.stringify({items:[summary],active:[summary]})),{items:[summary],active:[]})
})
