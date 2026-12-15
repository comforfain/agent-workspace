import assert from 'node:assert/strict'
import test from 'node:test'
import type {AutomaticStatus} from '../shared/automatic.ts'
import type {Competition} from '../server/competition-store.ts'
import {
  automaticSample, competitionSample, markRead, observe, restoreBook, sameRun,
  type NoticeTask, type NoticeBook, type Sample,
} from '../web/task-notices.ts'

const task = {id: 'task-1', projectId: 'project-1', title: '阅读清单｜需求', goal: '阅读清单｜需求以及私有内容'}
function auto(stage: AutomaticStatus['stage'], resuming?: AutomaticStatus['resuming'], info: NoticeTask = task) {
  return automaticSample({...info, automatic: {stage, resuming}})!
}
const empty = () => restoreBook(null)
function apply(book: NoticeBook, value: Sample, read = false) {
  return observe(book, value, 120, read)
}
function manual(status: Competition['status'], finishedAt: string | null = null, fusion?: Competition['fusion']) {
  return competitionSample(task, {id: 'round', taskId: task.id, status, finishedAt, fusion} as Competition)
}

test('首次载入不补发历史通知，工作区就绪和准备阶段都不算完成', () => {
  const book = empty()
  assert.equal(automaticSample(task), undefined)
  for (const stage of ['complete', 'attention', 'cancelled'] as const) {
    assert.equal(apply(book, auto(stage)), book)
  }
  const start = apply(book, auto('preparing'))
  assert.equal(start.active.length, 1)
  for (const stage of ['implementing', 'checking', 'repairing', 'rechecking', 'advising', 'fusing',
    'recommending', 'optimizing', 'stopping'] as const) {
    assert.equal(apply(start, auto(stage)), start)
  }
  assert.equal(start.items.length, 0)
})

test('只在当前执行确实结束后提醒，重复回执和迟到的旧状态不会重报', () => {
  for (const result of ['complete', 'attention', 'cancelled'] as const) {
    const started = apply(empty(), auto('implementing'))
    const end = apply(started, auto(result))
    assert.equal(end.active.length, 0)
    assert.equal(end.items[0].title, '阅读清单')
    assert.equal(end.items[0].result, result)
    assert.equal(end.items[0].read, false)
    assert.equal(apply(end, auto('implementing')), end)
    assert.equal(apply(end, auto(result)), end)
    assert.equal(apply(restoreBook(JSON.stringify(started)), auto(result), true).items[0].read, true)
    assert.doesNotMatch(JSON.stringify(end), /私有内容|需求/)
  }
})

test('同任务续跑仅替换上次通知，旧列表和后到的完成不能结束新一轮', () => {
  let book = apply(apply(empty(), auto('implementing')), auto('attention'))
  book = apply(book, auto('checking', 'pair'))
  assert.equal(book.items.length, 0)
  assert.equal(apply(book, auto('implementing')), book)
  assert.equal(apply(book, auto('attention')), book)
  book = apply(book, auto('attention', 'pair'))
  book = apply(book, auto('checking', 'fusion'))
  assert.equal(apply(book, auto('checking', 'pair')), book)
  book = apply(book, auto('complete', 'fusion'))
  assert.equal(book.items[0].runId, 'fusion')
  assert.equal(book.items[0].result, 'complete')
})

test('同名跨项目分别跟踪，读一个或读全部不影响执行状态', () => {
  const second = {...task, id: 'task-2', projectId: 'project-2'}
  let book = apply(apply(empty(), auto('implementing')), auto('advising', undefined, second))
  assert.equal(book.active.length, 2)
  book = apply(book, auto('attention'))
  assert.equal(book.active[0].taskId, second.id)
  assert.equal(apply(book, auto('complete', undefined, {...task, projectId: second.projectId})), book)
  book = apply(book, auto('complete', undefined, second))
  assert.equal(book.items[0].projectId, second.projectId)
  const read = markRead(book, second.id)
  assert.deepEqual(read.items.map(item => item.read), [true, false])
  assert.equal(markRead(read, second.id), read)
  assert.ok(markRead(read).items.every(item => item.read))
  assert.deepEqual(restoreBook(JSON.stringify(read)), read)
})

test('手动执行要求对应编号和结束时间，部分完成提示查看，自动流程不再发手动通知', () => {
  const running = manual('running')!
  const start = apply(empty(), running)
  assert.equal(manual('succeeded'), undefined)
  assert.equal(manual('cancelling')?.result, undefined)
  assert.equal(manual('failed', 'end')?.result, 'attention')
  assert.equal(manual('interrupted', 'end')?.result, 'attention')
  assert.equal(manual('cancelled', 'end')?.result, 'cancelled')
  const partial = manual('partial', 'end')!
  assert.equal(apply(start, partial).items[0].result, 'attention')
  assert.equal(apply(start, {...partial, watch: {...running.watch, runId: 'other'}}), start)
  assert.equal(competitionSample(task, {id: 'round', taskId: 'other', status: 'running'} as Competition), undefined)
  assert.equal(competitionSample({...task, automatic: {stage: 'implementing'}},
    {id: 'round', taskId: task.id, status: 'running'} as Competition), undefined)
  const automatic = apply(empty(), auto('implementing'))
  assert.equal(apply(automatic, running), automatic)
})

test('融合 C 独立计时，验收期间 A/B 的结束回执不触发第二次完成', () => {
  const fusion = (status: string, finishedAt: string | null = null) => manual('succeeded', 'ab-end',
    {id: 'fusion-id', status, finishedAt} as Competition['fusion'])!
  const done = apply(apply(empty(), manual('running')!), manual('succeeded', 'end')!)
  const fusing = apply(done, fusion('running'))
  assert.ok(sameRun(fusion('verifying').watch, fusing.active[0]))
  assert.equal(apply(fusing, fusion('verifying')), fusing)
  assert.equal(apply(fusing, manual('succeeded', 'end')!), fusing)
  const end = apply(fusing, fusion('succeeded', 'c-end'))
  assert.equal(end.items.length, 1)
  assert.equal(end.items[0].kind, 'fusion')
})

test('标签页恢复时忽略无效状态和重复项，不信任存储中的路径、正文或任意字段', () => {
  const start = apply(empty(), auto('advising'))
  const good = start.active[0]
  assert.deepEqual(restoreBook('bad json'), empty())
  assert.deepEqual(restoreBook(JSON.stringify({items: [null, good], active: [
    {...good, taskId: '../bad'}, {...good, kind: 'unknown'}, {...good, runId: 'wrong'},
    {...good, goal: 'secret'}, good,
  ]})), start)
  const done = apply(start, auto('complete'))
  const item = done.items[0]
  assert.deepEqual(restoreBook(JSON.stringify({active: [], items: [
    {...item, at: 9e15}, {...item, result: 'bad'}, {...item, path: 'hidden'}, item,
  ]})), done)
})
