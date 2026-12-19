import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AgentRegistry } from '../server/agents.ts'
import { automaticAssignments } from '../shared/automatic-plan.ts'
import type { AgentInfo } from '../shared/agents.ts'
import { loadComponent } from './render-component.ts'

function fixture(id = 'codex'): AgentInfo {
  return {
    id, name: id, installed: true, version: 'fixture',
    capabilities: {
      readOnly: true, write: true, cancellation: true, resume: false, streaming: false,
      interactiveApproval: false, usage: false,
    },
    defaultModel: { model: 'base', reasoningEffort: 'high' },
    models: [
      { model: 'base', efforts: ['high'] }, { model: 'other', efforts: ['medium'] },
      { model: 'gpt-6.1-sol', efforts: ['low', 'high'] },
    ],
  }
}

test('A 沿用工作台配置，B 优先使用同引擎缓存中的 gpt-6.1-sol low，两路配置通过服务端校验', () => {
  const info = fixture()
  const registry = new AgentRegistry(info.id, [{ info, start: () => assert.fail('选型不应调用模型') }])
  const pair = automaticAssignments(registry.list(), registry.defaultAgentId)
  assert.deepEqual(pair, { A: { agentId: 'codex' }, B: { agentId: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'low' } })
  const bound = registry.assignments(['A', 'B'], pair)
  assert.deepEqual(bound.get('A'), { agentId: info.id, ...info.defaultModel })
  assert.deepEqual(bound.get('B'), pair.B)
})

test('缺少 low 或首选型号与默认相同时，按目录顺序另选型号，不推测推理档位', () => {
  const info = fixture()
  info.models[2].efforts = ['high']
  assert.deepEqual(automaticAssignments([info], info.id)?.B, { agentId: info.id, model: 'other' })
  info.defaultModel = { model: 'gpt-6.1-sol' }
  info.models[2].efforts = ['low']
  assert.deepEqual(automaticAssignments([info], info.id)?.B, { agentId: info.id, model: 'base' })
})

test('只有默认型号或缺少缓存时，保留两个独立的默认配置，不借用其他引擎的型号', () => {
  const info = fixture()
  info.models = info.models.slice(0, 1)
  const expected = { A: { agentId: info.id }, B: { agentId: info.id } }
  const plan = automaticAssignments([fixture('other'), info], info.id)
  assert.deepEqual(plan, expected)
  assert.notEqual(plan.A, plan.B)
  info.models = []
  info.defaultModel = null
  assert.deepEqual(automaticAssignments([info], info.id), expected)
})

test('各做一版只要求可写，双人协作必须让默认引擎只读检查，两个模式都要能停止', () => {
  const writer = fixture('writer')
  writer.capabilities.readOnly = false
  const reviewer = fixture('reviewer')
  reviewer.capabilities.write = false
  assert.equal(automaticAssignments([writer], writer.id, 'pair'), undefined)
  assert.deepEqual(automaticAssignments([writer], writer.id, 'compare'), {
    A: {agentId: 'writer'}, B: {agentId: 'writer', model: 'gpt-6.1-sol', reasoningEffort: 'low'},
  })
  const plan = automaticAssignments([writer, reviewer], reviewer.id, 'pair')!
  const registry = new AgentRegistry(reviewer.id, [writer, reviewer].map(info => ({
    info, start: () => assert.fail('推荐不能运行助手'),
  })))
  assert.equal(registry.write(plan.A).agentId, writer.id)
  assert.equal(registry.review(plan.B).agentId, reviewer.id)
  writer.capabilities.cancellation = false
  for (const mode of ['pair', 'compare'] as const) {
    assert.equal(automaticAssignments([writer, reviewer], reviewer.id, mode), undefined)
  }
})

test('默认型号被拒时双人任务能明确换一组，自动网页固定用默认模型点评，不能启动', () => {
  const info = fixture()
  info.unavailableModels = ['base', 'other']
  info.models.push({ model: 'gpt-6.1-terra', efforts: ['low'] })
  const previous = structuredClone(info)
  assert.equal(automaticAssignments([info], info.id), undefined)
  for (const mode of ['pair', 'compare'] as const) {
    const plan = automaticAssignments([info], info.id, mode)
    assert.deepEqual(plan, {
      A: {agentId: info.id, model: 'gpt-6.1-terra', reasoningEffort: 'low'},
      B: {agentId: info.id, model: 'gpt-6.1-sol', reasoningEffort: 'low'},
    })
  }
  assert.deepEqual(info, previous)
})

test('只有一个备选型号时独立分配，不猜档位，也不会把拒绝过的型号推荐给另一位助手', () => {
  const info = fixture()
  info.unavailableModels = ['base', 'gpt-6.1-sol']
  const only = { agentId: info.id, model: 'other' }
  for (const mode of ['pair', 'compare'] as const) {
    const pair = automaticAssignments([info], info.id, mode)!
    assert.deepEqual(pair, {A: only, B: only})
    assert.notEqual(pair.A, pair.B)
  }
  info.unavailableModels.push('other')
  for (const mode of ['pair', 'compare'] as const) {
    assert.equal(automaticAssignments([info], info.id, mode), undefined)
  }
})

test('默认引擎只能只读时，跳过未安装、只检测和不可停止的引擎', () => {
  const reviewer = fixture()
  reviewer.capabilities.write = false
  const probe = fixture('probe')
  probe.capabilities.readOnly = probe.capabilities.write = probe.capabilities.cancellation = false
  const missing = fixture('missing')
  missing.installed = false
  const unstoppable = fixture('unstoppable')
  unstoppable.capabilities.cancellation = false
  const directory = [probe, missing, unstoppable, reviewer]
  assert.equal(automaticAssignments(directory, reviewer.id), undefined)
  const writer = fixture('writer')
  writer.capabilities.readOnly = false
  const blocked = fixture('blocked')
  blocked.unavailableModels = ['base']
  blocked.models = []
  const pair = automaticAssignments([...directory, blocked, writer], reviewer.id)
  assert.equal(pair?.A.agentId, writer.id)
  assert.equal(pair?.B.agentId, writer.id)
  assert.equal(automaticAssignments([...directory, blocked, writer], reviewer.id, 'pair')?.A.agentId, writer.id)
})

test('即使有可用写入引擎，默认引擎无法只读比较或停止时也禁止启动', () => {
  const other = fixture('other')
  assert.equal(automaticAssignments([other], 'missing'), undefined)
  for (const capability of ['readOnly', 'cancellation'] as const) {
    const reviewer = fixture()
    reviewer.capabilities[capability] = false
    assert.equal(automaticAssignments([reviewer, other], reviewer.id), undefined)
  }
  assert.equal(automaticAssignments([{ ...fixture(), installed: false }, other], 'codex'), undefined)
})

const { AutomaticStart, AutomaticScope, automaticAttempt } =
  await loadComponent<typeof import('../web/automatic-start.tsx')>('web/automatic-start.tsx')

test('重试同一草稿沿用原请求编号，修改需求或换模型后重新生成', () => {
  const pair = automaticAssignments([fixture()], 'codex')!
  const first = automaticAttempt('读书计划', pair)
  const restored = JSON.parse(JSON.stringify(first))
  assert.match(first.requestId, /^[0-9a-f-]{36}$/)
  assert.equal(automaticAttempt(' 读书计划 ', pair, restored).requestId, first.requestId)
  const reordered = { ...pair, B: { reasoningEffort: 'low', model: 'gpt-6.1-sol', agentId: 'codex' } }
  assert.equal(automaticAttempt('读书计划', reordered, restored).requestId, first.requestId)
  assert.notEqual(automaticAttempt('运动计划', pair, restored).requestId, first.requestId)
  assert.notEqual(automaticAttempt('读书计划', { ...pair, B: pair.A }, restored).requestId, first.requestId)
  assert.notEqual(automaticAttempt('读书计划', pair).requestId, first.requestId)
})

test('入口只需填写一项需求，展示执行及发送范围，缺少引擎时无法确认', () => {
  const render = (initialGoal?: string) => renderToStaticMarkup(createElement(AutomaticStart, {
    initialGoal,
    project: {id: 'project', name: '项目', path: 'fixture'}, onCreated: () => assert.fail('首屏不应创建任务'),
  }))
  const draft = render()
  assert.equal(draft.match(/<textarea\b/g)?.length, 1)
  assert.match(draft, /<textarea[^>]*maxlength="10000"/i)
  const examples = draft.match(/<button type="button"[^>]*>.*?<\/button>/g) ?? []
  assert.deepEqual(examples.map(item => item.replace(/<[^>]+>/g, '')), ['阅读清单', '学习计划', '灵感画廊'])
  const submits = draft.match(/<button type="submit"[^>]*>.*?<\/button>/g) ?? []
  assert.equal(submits.length, 1)
  assert.match(submits[0], /^<button[^>]*disabled/)
  assert.equal(submits[0].replace(/<[^>]+>/g, ''), '查看协作计划')
  assert.doesNotMatch(draft, /确认并开始|type="checkbox"/)
  const html = render('制作阅读页面')
  assert.match(html, /请检查本机配置.*<button type="button"[^>]*disabled[^>]*>确认并开始/)
  const options = html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? []
  assert.equal(options.length, 2)
  for (const id of ['automatic-pipeline', 'automatic-repair']) {
    const option = options.find(item => item.includes('id="' + id + '"'))
    assert.ok(option)
    assert.doesNotMatch(option, /\b(?:checked|required)\b/)
    assert.match(option, /autocomplete="off"/i)
    assert.match(option, /disabled/)
  }
  assert.match(html, /完整协作.*最多 3 次模型调用/)
  const visible = html.replace(/<details\b[^>]*>(<summary>.*?<\/summary>).*?<\/details>/g, '$1').replace(/<[^>]+>/g, '')
  assert.match(visible, /分头制作两版网页.*在本机试用.*AI 比较两版/)
  assert.match(visible, /完整协作.*最多增加 3 次调用.*再做第三版.*三版中推荐一版.*必要时再改排版/)
  assert.match(visible, /出错时自动修复.*最多增加 2 次调用.*每版最多修一次，修完再检查/)
  assert.match(visible, /需求和代码改动会发送给模型.*请勿输入敏感信息.*只改副本，原项目保持原样.*由你决定用哪版/)
  assert.match(html, /Git 仓库根目录.*至少要保存过一个版本.*改动都要先提交/)
  assert.match(visible, /最多 3 次模型调用.*使用本机账号配额.*发送范围与权限.*确认并开始/)
  for (const text of ['创建两个独立的 Git 工作区', '在本机检查能否显示', '不会合并或写入原项目', '本机账号配额',
    '出错时自动修复并复验', '先保留原版快照', '原模型在出错的工作区各修一次', '最多额外调用 2 次模型',
    '只读比较', '需求、检查标准和两版文本改动', '请勿输入敏感信息']) assert.ok(html.includes(text), text)
})

test('完整协作和一次修复分别授权，调用上限与发送范围随选择变化', () => {
  for (const [pipeline, repair, limit] of [[false, false, 3], [false, true, 5], [true, false, 6], [true, true, 8]] as const) {
    const html = renderToStaticMarkup(createElement(AutomaticScope, {pipeline, repair}))
    const summary = html.match(/<summary>(.*?)<\/summary>/)?.[1] ?? ''
    assert.ok(summary.includes('最多 ' + limit + ' 次模型调用'))
    assert.ok(summary.includes('使用本机账号配额'))
    assert.ok(summary.includes('发送范围与权限'))
    assert.equal(html.includes('已计入上限'), repair)
    if (pipeline) {
      assert.match(html, /最多 4 个独立 Git 工作区.*B 的模型融合出 C.*默认模型再比较三版.*排版问题.*一次优化/)
      assert.match(html, /预览源码.*操作摘要.*点评.*电脑首屏排版统计.*修改建议.*不发送截图.*不自动重试、采纳或合并/)
      assert.doesNotMatch(html, /手机/)
    } else assert.doesNotMatch(html, /融合出 C|一次优化/)
  }
})

test('仅在触发修复后展示修复和复验进度，两阶段都可停止', async () => {
  const { AutomaticProgress } = await loadComponent<typeof import('../web/task-progress.tsx')>('web/task-progress.tsx')
  const progress = (status: import('../shared/automatic.ts').AutomaticStatus) =>
    renderToStaticMarkup(createElement(AutomaticProgress, { status, busy: false, cancel() {} }))
  assert.doesNotMatch(progress({stage: 'checking'}), /修复问题|复验页面/)
  const repair = progress({stage: 'repairing', repairSlots: ['B']})
  const check = progress({stage: 'rechecking', repairSlots: ['A', 'B']})
  assert.match(repair, /正在修复方案 B/)
  assert.match(check, /正在复验方案 A、B/)
  for (const html of [repair, check]) {
    assert.match(html, /修复问题.*复验页面.*AI 比较代码/)
    assert.equal(html.match(/aria-current="step"/g)?.length, 1)
    assert.match(html, /<button[^>]*>停止自动协作<\/button>/)
    assert.doesNotMatch(html, /disabled/)
  }
  assert.match(progress({stage: 'stopping'}), /<button[^>]*disabled[^>]*>停止自动协作<\/button>/)
  assert.doesNotMatch(progress({stage: 'advising'}), /融合方案 C|比较三版|按需优化/)
  assert.match(progress({stage: 'checking', pipeline: true}), /融合方案 C.*比较三版.*按需优化/)
  const resumed = progress({stage: 'checking', pipeline: true, resuming: 'fusion'})
  assert.match(resumed, /从现有三版继续.*检查页面.*比较三版.*按需优化/)
  assert.doesNotMatch(resumed, /制作两版网页|AI 比较代码|融合方案 C/)
  for (const stage of ['fusing', 'recommending', 'optimizing'] as const) {
    const html = progress({stage, pipeline: true, repairSlots: ['B']})
    assert.equal(html.match(/aria-current="step"/g)?.length, 1)
    assert.match(html, /停止自动协作.*复验页面.*AI 比较代码.*融合方案 C.*比较三版/)
    assert.doesNotMatch(html, /disabled|正在停止自动协作/)
  }
})
