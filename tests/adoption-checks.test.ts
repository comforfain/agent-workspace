import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {checkVersion, type LocalReport} from '../shared/local-checks.ts'
import type {AdoptionChecksProps} from '../web/adoption-checks.tsx'
import {resultVerdict} from '../web/result-verdict.ts'
import {loadComponent} from './render-component.ts'

const {AdoptionChecks} = await loadComponent<typeof import('../web/adoption-checks.tsx')>('web/adoption-checks.tsx')
const checkedAt = '2026-12-15T06:30:00Z'
const hash = 'a'.repeat(64)
const local: LocalReport = {version:checkVersion, slot:'A', snapshotHash:hash, checkedAt, checks:[
  {id:'markdown-count', label:'统计任务', status:'pass', file:'private.mjs', detail:'raw-output'},
]}
const inventory = {status:'complete' as const, missingCount:0, samples:[]}
const report = {total:13, failed:0, skipped:0, files:2, checkedAt}
const view = (props: Omit<AdoptionChecksProps,'slot'|'snapshotHash'>) =>
  renderToStaticMarkup(createElement(AdoptionChecks, {slot:'A', snapshotHash:hash, ...props}))

test('B 的疑问、试用反馈和各项失败同时保留，自动检查摘要不会再重复同一问题', () => {
  const failed: LocalReport = {...local, checks:[{...local.checks[0], status:'fail'}]}
  const verdict = resultVerdict({slot:'A', hash, local:failed, inventory, review:'uncertain', trialIssue:true})
  const html = view({local:failed, verdict, verified:true, unchecked:true, caution:true, review:'uncertain',
    projectReport:{...report, failed:3, skipped:2}, pageCheck:'fail', trialIssue:true, webpage:'issue', assistantIssue:true})
  for (const phrase of ['试用方案 A 时发现了问题', '统计任务', '项目补测还有没通过', '3 项', '跳过了部分测试',
    '2 项', '网页脚本检查没通过', '网页操作还需要核实', 'B 检查后还有疑问', '助手提到有检查没通过']) {
    assert.equal(html.split(phrase).length - 1, 1, phrase)
  }
  assert.doesNotMatch(html,/raw-output|private.mjs|接着改|之前的检查还有疑问|上次的问题还需要核对|<button|<input/)
})

test('未核实与检查失败分开说明，保留测试覆盖、网页版本和本人试用的独立提醒', () => {
  const unverified = {...local, checks:[{...local.checks[0], unverified:true}]}
  for (const pageCheck of ['unchecked', 'unknown'] as const) {
    const html = view({local:unverified, verified:false, unchecked:true, pageCheck, incomplete:true, webpage:'mismatch'})
    assert.match(html, /网页检查和当前版本对不上.*本机检查有 1 项未核实.*网页脚本还没检查完.*项目测试可能没跑全.*这次还没重新验收/)
    assert.doesNotMatch(html, /没通过|修好|上次的问题还需要核对/)
  }
  assert.match(view({trialIssue:true, webpage:'issue', incomplete:true}), /试用方案 A 时发现了问题.*网页操作还需要核实.*项目测试可能没跑全/)
  assert.match(view({unchecked:true}), /上次的问题还需要核对/)
})

test('保留 B 的具体结论和助手提示，不把审查意见算作本机失败，也不带入别版的项目名称', () => {
  const wrong: LocalReport = {...local, slot:'B', checks:[{...local.checks[0], status:'fail'}]}
  const html = view({review:'changes', caution:true, local:wrong, assistantIssue:true})
  assert.match(html,/B 建议修改这版.*本机检查记录和这版对不上.*助手提到有检查没通过/)
  assert.doesNotMatch(html,/统计任务|B 检查后还有疑问|本机检查有 1 项没通过|接着改/)
  const old = view({local:{...wrong,slot:'A',snapshotHash:'b'.repeat(64)}})
  assert.match(old,/本机检查记录和这版对不上/)
  assert.doesNotMatch(old,/统计任务/)
  assert.match(view({caution:true}),/之前的检查还有疑问/)
})

test('没有其他风险时沿用验收结论，已通过的补测无需重跑，核对文件不能冒充功能验收', () => {
  const verdict = resultVerdict({slot:'A', hash, local, inventory})
  const html = view({verified:true, verdict, local, pageCheck:'pass', projectReport:report})
  assert.match(html,/本次验收只覆盖试过的功能/)
  assert.doesNotMatch(html,/补测|跳过|没通过|warning|还没重新验收/)
  const fileOnly = {...local, checks:[{...local.checks[0], id:'html'}]}
  const fileVerdict = resultVerdict({slot:'A', hash, local:fileOnly, inventory})
  assert.match(view({verified:false, verdict:fileVerdict, local:fileOnly}),/还没重新验收.*不代表功能都能用.*文件检查通过.*还没试过/)
})
