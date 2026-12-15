import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Candidate, CandidateExecution, Competition } from '../server/competition-store.ts'
import type { AutomaticStatus } from '../shared/automatic.ts'
import type { WebIteration, WebVersions } from '../shared/web-versions.ts'
import { loadComponent } from './render-component.ts'

const {AutomaticProgress, ManualProgress, OptimizationLine} =
  await loadComponent<typeof import('../web/task-progress.tsx')>('web/task-progress.tsx')
const startedAt = '2026-12-12T00:00:00Z'
const finishedAt = '2026-12-12T00:01:03Z'

function candidate(slot: string, status: CandidateExecution['status']): Candidate {
  const done = !['running', 'verifying', 'cancelling'].includes(status)
  return {
    id: 'candidate-' + slot, kind: slot === 'C' ? 'fusion' : 'implementation',
    slot, path: 'private-directory', branch: 'private-branch', executions: [{
      id: 'run-' + slot, slot, status, model: 'model-' + slot, reasoningEffort: 'low',
      startedAt, finishedAt: done ? finishedAt : null, nativeSessionId: null, usage: null,
      files: [], commands: [{command: 'private-command', exitCode: 0}],
      summary: '<b>最近进度</b>', error: null,
    }],
  }
}

function pair(): Competition {
  return {
    id: 'round', taskId: 'task', workflow: 'implementing', status: 'running', startedAt,
    finishedAt: null, model: 'round-default', reasoningEffort: null, handoffRevision: null,
    candidates: [candidate('A', 'succeeded'), candidate('B', 'running')], lanes: [],
  }
}

function render(competition: Competition, status: AutomaticStatus = {stage: 'implementing'}, unavailable = false) {
  return renderToStaticMarkup(createElement(AutomaticProgress, {
    taskId: 'task', status, competition, busy: false, unavailable, refresh() {},
    cancel() { assert.fail('读取执行进度不应停止任务') },
  }))
}

test('一版先完成时显示各自的模型、最近说明和真实活动，生成与通过检查分别显示', () => {
  const record = pair()
  const b = record.candidates[1].executions[0]
  b.commands = Array(64).fill(b.commands[0])
  const html = render(record)
  assert.match(html, /方案 A 已生成，B 仍在制作/)
  assert.match(html, /方案 A.*model-A.*Codex · low.*用时 1 分 3 秒.*方案 B.*制作中.*model-B.*已记录最近 64 条命令/)
  assert.match(html, /<details class="live-note"><summary>最近的模型说明.*&lt;b&gt;最近进度&lt;\/b&gt;/)
  assert.equal(html.match(/停止自动协作/g)?.length, 1)
  assert.equal(html.match(/没有记录到文件改动/g)?.length, 1)
  assert.doesNotMatch(html, /round-default|private-|<b>|检查通过|%|预计|<form/)
})

test('断开后隐去上次状态，恢复后重读，其他任务的模型和活动不会混入', () => {
  const record = pair()
  const html = render(record, {stage: 'implementing'}, true)
  assert.match(html, /停止自动协作.*暂时无法更新.*重新读取/)
  assert.doesNotMatch(html, /model-A|model-B|已生成|最近进度|用时/)
  assert.match(render(record), /model-A/)
  record.taskId = 'other'
  assert.doesNotMatch(render(record), /model-A|model-B|已生成|最近进度|用时/)
})

test('任务连接失效期间只显示上次阶段，隐藏过时的计时和后续指引', () => {
  const html = renderToStaticMarkup(createElement(AutomaticProgress, {
    taskId: 'task', status: {stage: 'optimizing', pipeline: true}, competition: pair(),
    busy: false, stale: true, cancel() {}, optimization: 'stale-iteration',
  }))
  assert.match(html, /上次进度 · 优化推荐版.*停止自动协作.*恢复连接/)
  assert.doesNotMatch(html, /用时|stale-iteration|model-A|aria-current|查看执行步骤/)
})

test('修复过程不展示旧模型和旧活动，停止后按钮锁定并保留已完成项', () => {
  const record = pair()
  const repairing: AutomaticStatus = {stage: 'repairing', repairSlots: ['B']}
  assert.match(render(record, repairing), /准备修复/)
  assert.doesNotMatch(render(record, repairing), /model-B/)
  record.candidates[1].executions.push({...candidate('B', 'running').executions[0], id: 'fix', model: 'repair-model'})
  const html = render(record, repairing)
  assert.match(html, /正在修复方案 B.*已生成.*修复中.*repair-model/)
  assert.doesNotMatch(html, /model-B/)
  const stopping = render(record, {stage: 'stopping'})
  assert.match(stopping, /disabled.*停止自动协作.*已生成.*正在停止/)
  assert.doesNotMatch(stopping, /查看执行步骤|aria-current|已停止/)
})

test('续跑保留本机复核标识，融合复验显示三版并区分本机操作', () => {
  const record = pair()
  record.candidates[0].executions.unshift({...candidate('A', 'failed').executions[0], id: 'timeout'})
  record.candidates[0].executions[1].recoveredFrom = 'timeout'
  record.candidates[1] = candidate('B', 'succeeded')
  record.candidates.push(candidate('C', 'verifying'))
  record.status = 'succeeded'
  const html = render(record, {stage: 'fusing', pipeline: true, resuming: 'pair'})
  assert.match(html, /正在复查融合后的三版网页.*本机复核通过.*未重新调用模型.*方案 C.*本机复验中.*model-C/)
  assert.equal(html.match(/用时 /g)?.length, 2)
  assert.equal(html.match(/最近的模型说明/g)?.length, 2)
  assert.doesNotMatch(html, /制作两版网页|已记录 1 条命令/)
})

test('手动任务只修一版时显示对应的助手和剩余次数', () => {
  const record = pair()
  const b = candidate('B', 'succeeded')
  b.executions.push({...candidate('B', 'running').executions[0], id:'fix-B'})
  record.candidates[1] = b
  const html = renderToStaticMarkup(createElement(ManualProgress, {taskId:'task', competition:record}))
  assert.match(html, /正在修复方案 B.*最后一轮.*再检查一次/)
  assert.doesNotMatch(html, /正在修复方案 A|B 仍在制作/)
})

test('手动任务沿用原有停止按钮，单路报错时不宣称两版完成', () => {
  const record = pair()
  record.candidates[0] = candidate('A', 'failed')
  record.candidates[0].executions[0].error = '执行超时'
  const html = renderToStaticMarkup(createElement(ManualProgress, {taskId: 'task', competition: record},
    createElement('button', {}, '停止并行实现')))
  assert.match(html, /方案 A 未完成.*停止并行实现.*执行失败.*查看原因.*执行超时.*model-B/)
  assert.equal(html.match(/<button/g)?.length, 1)
  assert.doesNotMatch(html, /停止自动协作|两版已生成/)
})

test('仅展示与推荐版匹配的首次自动优化，不混入手动版本', () => {
  const item: WebIteration = {
    id: 'new', number: 1, baseId: 'B', request: 'private-request', path: 'private-directory',
    status: 'verifying', model: 'optimize-model', reasoningEffort: 'low', startedAt, finishedAt: null, error: null,
  }
  const show = (fields: Partial<WebVersions>) => renderToStaticMarkup(createElement(OptimizationLine, {
    versions: {revision: 1, proposed: 'B', iterations: [item], ...fields},
  }))
  assert.match(show({}), /基于方案 B.*正在本机检查.*optimize-model · low.*用时/)
  assert.doesNotMatch(show({}), /private-/)
  for (const fields of [{proposed: 'A'}, {adopted: 'B'}, {iterations: []}, {iterations: [item, item]}]) {
    assert.equal(show(fields), '')
  }
})
