import assert from 'node:assert/strict'
import test from 'node:test'
import type {AutomaticStatus} from '../shared/automatic.ts'
import type {PairRun, PairStage} from '../shared/pair.ts'
import type {Competition} from '../server/competition-store.ts'
import {loadComponent} from './render-component.ts'
import {
  automaticSample, collaborationSample, competitionSample, markRead, observe, restoreBook, sameRun,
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

const receipt: PairRun = {
  id: 'run-1', taskId: task.id, stage: 'writing', startedAt: 'start',
  writer: {agentId: 'codex', model: 'first', reasoningEffort: 'low'},
  reviewer: {agentId: 'codex', model: 'second', reasoningEffort: 'low'},
  rounds: [{summary: '私有审查内容', snapshotHash: 'hash', files: []}],
}

test('单人修改沿用执行编号，刷新后能区分修改完成、停止和中断，不暗示有第二位助手检查', async () => {
  const {noticeLabel} = await loadComponent<typeof import('../web/notice-inbox.tsx')>('web/notice-inbox.tsx')
  const solo: PairRun = {...receipt, mode: 'solo', reviewer: null}
  const start = competitionSample(task, null, solo)!
  assert.deepEqual(start.watch, {projectId: task.projectId, taskId: task.id, title: '阅读清单',
    kind: 'collaboration', mode: 'solo', runId: 'run-1', attempt: 0})
  const book = restoreBook(JSON.stringify(apply(empty(), start)))
  assert.deepEqual(book.active, [start.watch])
  const sample = (stage: PairStage, finishedAt?: string) => collaborationSample(book.active[0],
    {id: solo.id, taskId: task.id, stage, mode: 'solo', finishedAt, attempt: 0})
  for (const stage of ['writing', 'cancelling'] as const) {
    assert.equal(apply(book, sample(stage)!), book)
    assert.equal(sample(stage, 'end'), undefined)
  }
  for (const [stage, label] of [
    ['written', '单人修改已完成'], ['cancelled', '单人修改已停止'],
    ['failed', '单人修改需要查看'], ['interrupted', '单人修改需要查看'],
  ] as const) {
    assert.equal(sample(stage), undefined)
    const end = sample(stage, 'end')!
    const updated = apply(book, end)
    assert.deepEqual(updated.active, [])
    assert.equal(noticeLabel(updated.items[0]), label)
    assert.equal(apply(updated, end), updated)
    assert.deepEqual(restoreBook(JSON.stringify(updated)), updated)
    assert.doesNotMatch(JSON.stringify(updated), /私有|reviewer|summary/)
  }
})

test('不把单人修改当成双人审查通过，忽略不匹配的阶段、模式和存储记录', () => {
  const start = competitionSample(task, null, {...receipt, mode: 'solo', reviewer: null})!
  const pair = competitionSample(task, null, receipt)!
  assert.equal(sameRun(start.watch, pair.watch), false)
  const summary = {id: receipt.id, taskId: task.id, attempt: 0, finishedAt: 'end'}
  assert.equal(collaborationSample(pair.watch, {...summary, stage: 'written'}), undefined)
  assert.equal(collaborationSample(start.watch, {...summary, stage: 'passed', mode: 'solo'}), undefined)
  assert.equal(collaborationSample(start.watch, {...summary, stage: 'failed'}), undefined)
  assert.equal(collaborationSample(start.watch, {...summary, mode: 'unknown' as 'solo', stage: 'failed'}), undefined)
  assert.equal(collaborationSample(start.watch, {...summary, finishedAt: undefined, mode: 'solo', stage: 'reviewing'}), undefined)
  assert.deepEqual(restoreBook(JSON.stringify({active: [{...start.watch, mode: 'unknown'}],
    items: [{...start.watch, kind: 'pair', result: 'complete', at: 120, read: false}]})), empty())
})

test('双人协作启动后只报告本轮最终结果，刷新后继续跟踪，不保留审查内容或错误详情', () => {
  const start = competitionSample(task, null, receipt)!
  assert.deepEqual(start.watch, {projectId: task.projectId, taskId: task.id, title: '阅读清单',
    kind: 'collaboration', runId: 'run-1', attempt: 0})
  const summary = (stage: PairStage, finishedAt?: string) =>
    collaborationSample(start.watch, {id: 'run-1', taskId: task.id, stage, finishedAt, attempt: 0})
  const book = restoreBook(JSON.stringify(apply(empty(), start)))
  assert.deepEqual(book.active, [start.watch])
  for (const stage of ['writing', 'reviewing', 'repairing', 'rechecking', 'cancelling'] as const) {
    assert.equal(apply(book, summary(stage)!), book)
    assert.equal(summary(stage, 'end'), undefined)
  }
  assert.equal(collaborationSample(start.watch, {...receipt, taskId: 'other', attempt: 0}), undefined)
  assert.equal(collaborationSample(start.watch, {...receipt, attempt: -1}), undefined)
  for (const stage of ['passed', 'failed', 'attention', 'interrupted', 'cancelled'] as const) {
    assert.equal(summary(stage), undefined)
    const end = summary(stage, 'end')!
    assert.equal(apply(empty(), end).items.length, 0)
    const completed = apply(book, end)
    assert.equal(completed.active.length, 0)
    assert.equal(completed.items[0].result, stage === 'passed' ? 'complete' : stage === 'cancelled' ? 'cancelled' : 'attention')
    assert.equal(apply(completed, end), completed)
    assert.equal(apply(completed, start), completed)
    assert.deepEqual(restoreBook(JSON.stringify(completed)), completed)
  }
})

test('双人协作换模型后丢弃迟到的启动回执和失败提醒，只接收新编号的结果', () => {
  const initial = {...receipt, id: 'r1', rounds: []}
  const retry: PairRun = {...initial, id: 'r2', rejectedAttempts: [{...initial, finishedAt: 'end', error: '私有详情'}]}
  const first = competitionSample(task, null, initial)!
  const second = competitionSample(task, null, retry)!
  const failed = competitionSample(task, null, {...initial, stage: 'failed', finishedAt: 'end'})!
  const old = apply(apply(empty(), first), failed)
  const active = apply(old, second)
  assert.equal(active.items.length, 0)
  assert.equal(active.active[0].attempt, 1)
  assert.equal(apply(active, first), active)
  assert.equal(apply(active, failed), active)
  const done = apply(active, competitionSample(task, null, {...retry, stage: 'passed', finishedAt: 'end'})!, true)
  assert.equal(done.items[0].read, true)
  assert.equal(done.items[0].runId, 'r2')
  assert.doesNotMatch(JSON.stringify(done), /私有详情|私有内容/)
  assert.equal(apply(done, first), done)
  assert.equal(apply(done, failed), done)
})

test('只重跑 B 也算新一轮，保留 A 的换模型次数，刷新后只提醒新一轮的结果', () => {
  for (const stage of ['reviewing', 'rechecking'] as const) {
    const previous: PairRun = {...receipt, stage, rejectedAttempts: stage === 'reviewing' ? undefined : [
      {...receipt, id: 'rejected', finishedAt: 'before', error: '私有拒绝原因'},
    ]}
    const first = competitionSample(task, null, previous)!
    const interrupted = competitionSample(task, null, {...previous, stage: 'interrupted', finishedAt: 'stop'})!
    const old = apply(apply(empty(), first), interrupted)
    const retry: PairRun = {...previous, id: 'retry-b', startedAt: 'restart', reviewAttempts: [{
      id: previous.id, reviewer: previous.reviewer!, stage: 'interrupted', error: '私有中断原因',
      startedAt: previous.startedAt, finishedAt: 'stop',
    }]}
    const start = competitionSample(task, null, retry)!
    const attempt = stage === 'reviewing' ? 1 : 2
    assert.equal(start.watch.attempt, attempt)
    const active = restoreBook(JSON.stringify(apply(old, start)))
    assert.deepEqual(active, {active: [start.watch], items: []})
    assert.equal(apply(active, first), active)
    assert.equal(apply(active, interrupted), active)
    const summary = {id: retry.id, taskId: task.id, stage, attempt}
    assert.deepEqual(collaborationSample(active.active[0], summary), start)
    for (const [finalStage, result] of [['passed', 'complete'], ['attention', 'attention'], ['cancelled', 'cancelled']] as const) {
      const end: Sample = collaborationSample(active.active[0], {...summary, stage: finalStage, finishedAt: 'end'})!
      const done = apply(active, end)
      assert.deepEqual(done.active, [])
      assert.equal(done.items.length, 1)
      assert.equal(done.items[0].runId, retry.id)
      assert.equal(done.items[0].result, result)
      for (const late of [first, interrupted, start, end]) assert.equal(apply(done, late), done)
      assert.doesNotMatch(JSON.stringify(done), /私有|reviewer|summary|Attempts/)
    }
  }
})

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
