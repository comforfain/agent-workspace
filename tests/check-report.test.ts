import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { recommendChecks, type LocalReport } from '../shared/local-checks.ts'
import { loadComponent } from './render-component.ts'
import { composeRepair, repairItems } from '../web/repair-plan.ts'

const { CheckReport } = await loadComponent<typeof import('../web/check-report.tsx')>('web/check-report.tsx')
const repairDraft = (report: LocalReport) => composeRepair(repairItems(report))
type Item = LocalReport['checks'][number]

function check(status: Item['status'], file: string, id = 'list'): Item {
  return {status, file, id, label: '列表筛选', detail: '已试过搜索和状态组合。',
    fix: status === 'fail' ? '清除搜索后重新显示列表。' : undefined}
}

function report(slot: string, checks: Item[], hash = 'a'): LocalReport {
  return {slot, checks, version: 1, checkedAt: '2026-12-14T01:30:00Z', snapshotHash: hash.repeat(64)}
}

function render(reports: LocalReport[], previous?: LocalReport, review?: 'pass' | 'changes' | 'uncertain') {
  return renderToStaticMarkup(createElement(CheckReport, {reports, previous, review}))
}

test('没有报告时留空，没有检查项不报成通过', () => {
  assert.equal(render([]), '')
  const html = render([report('A', [])])
  assert.match(html, /没有检查记录/)
  assert.doesNotMatch(html, /\d+ 项通过/)
})

test('未核实的通过项在推荐、计数、首个提醒及两次明细中都显示没测到', () => {
  const unchecked = {...check('pass','a.html','jobs-filter'),unverified:true,detail:'这项肯定正常。'}
  const current = report('A',[unchecked])
  const previous = report('A',[unchecked],'b')
  for (const extra of [{},{supplemented:true},{pageChecks:true},{applied:true}]) {
    const html = renderToStaticMarkup(createElement(CheckReport,{reports:[current],previous,...extra}))
    assert.match(html,/上次的 1 项问题，这次有 1 项没测到。/)
    assert.match(html,/data-check="skip">1 项没测到.*check-first" data-check="skip">没测到「列表筛选」/)
    assert.match(html,/data-check="skip">没测到.*查看上次的结果.*data-check="skip">没测到/)
    assert.equal(html.match(/这项结果还没核实/g)?.length,2)
    assert.doesNotMatch(html,/这项肯定正常/)
    assert.doesNotMatch(html,/data-tone="ok"|data-check="pass"|建议先试方案|试过的操作都正常|试过的功能都正常/)
  }
  assert.equal(unchecked.status,'pass')
})

test('明确失败优先于未核实，正常通过项与修复建议照常保留', () => {
  const reports = [report('A',[check('pass','ok.html','jobs-list'),
    {...check('pass','unknown.html','jobs-filter'),unverified:true},
    {...check('fail','bad.html','jobs-search'),unverified:true,detail:'没有找到结果。'}])]
  const html = render(reports)
  assert.match(html,/1 项通过.*1 项没通过.*1 项没测到.*check-first" data-check="fail">没有找到结果。/)
  assert.match(html,/建议这样改.*bad.html.*unknown.html.*ok.html/)
  assert.deepEqual(reports[0].checks.map(item => item.status),['pass','pass','fail'])
})

test('两版只有一版通过操作检查时，仍要等网页脚本的结果才能推荐', () => {
  const reports = [report('A',[check('fail','a.html','jobs-filter')]), report('B',[check('pass','b.html','jobs-filter')])]
  assert.match(render(reports), /建议先试方案 B/)
  const html = renderToStaticMarkup(createElement(CheckReport, {reports, pageChecks:true,
    testInventory:{status:'complete',missingCount:0,samples:[]}}))
  assert.match(html,/方案 A 还有问题/)
  assert.doesNotMatch(html,/建议先试方案 B|data-tone="ok"/)
})

test('并排比较在首屏点出问题和没测到的项目，展开后才能看到文件名和修复建议', () => {
  const bad = check('fail', '<special>&.html')
  bad.detail = '同时选几个条件后，显示的任务不对。<script>test</script>'
  const reports = [
    report('A', [check('pass', 'task.js'), check('skip', 'unknown.py'), bad]),
    report('B', [check('pass', 'ok.html')], 'b')
  ]
  const html = render(reports)
  const top = html.split('</summary>')[0]
  assert.match(top, /自动检查结果.*方案 A.*1 项通过.*1 项没通过.*1 项没测到.*同时选几个条件后，显示的任务不对/)
  assert.doesNotMatch(top, /special|清除搜索|unknown.py/)
  assert.match(html, /建议这样改.*清除搜索.*&lt;special&gt;&amp;.html/)
  assert.match(html, /&lt;script&gt;test&lt;\/script&gt;/)
  assert.doesNotMatch(html, /<script>|<details open|[a-f0-9]{64}/)
  assert.ok(html.indexOf('special') < html.indexOf('unknown.py'))
  assert.ok(html.indexOf('unknown.py') < html.indexOf('task.js'))
  assert.match(html, /方案 B 的检查结果/)
  assert.deepEqual(reports[0].checks.map(item => item.status), ['pass', 'skip', 'fail'])
})

test('检查结论沿用共用推荐规则，保留 B 的疑问和未测项目', () => {
  const reports = [report('A', [check('pass', 'a.ts'), check('skip', 'other.py')])]
  for (const review of ['uncertain', 'changes', 'pass'] as const) {
    const verdict = recommendChecks(reports, review)
    const html = render(reports, undefined, review)
    assert.ok(html.includes(verdict.headline) && html.includes(verdict.detail))
    assert.ok(html.includes('data-tone="' + verdict.tone + '"'))
    assert.match(html, /没测到「列表筛选」/)
  }
})

test('已经用到原项目的版本只给修复提示，草稿只包含明确失败的项目', () => {
  const saved = report('B', [check('fail', 'old.html'), {...check('skip', 'hidden'), label:'跳过项'},
    {...check('pass', 'ok'), label:'通过项'}])
  const html = renderToStaticMarkup(createElement(CheckReport, {reports:[saved], applied:true}))
  assert.match(html,/已用的这版还有问题.*当时用到原项目的方案 B.*之后的改动/)
  assert.doesNotMatch(html, /再用到原项目/)
  assert.match(repairDraft(saved), /保留原来的业务逻辑.*\n1\. 列表筛选.*重新显示列表/)
  assert.doesNotMatch(repairDraft(saved), /跳过项|通过项|old\.html/)
  assert.equal(repairDraft(report('A',[check('skip','missing')])), '')
})

test('复测按文件和项目配对，不把消失或未测的检查算成已修好', () => {
  const previous = report('A', ['a', 'b', 'c', 'd'].map(file => check('fail', file)), 'b')
  const current = report('A', [check('pass', 'a'), check('fail', 'b'), check('skip', 'c'), check('pass', 'e')])
  const html = render([current], previous)
  assert.match(html, /上次没通过的 4 项，这次有 1 项通过，1 项仍有问题，2 项没测到。/)
  assert.match(html, /查看上次的结果.*方案 A 上次的检查结果/)
  for (const other of [current, {...previous, slot: 'B'}, {...previous, version: 2}]) {
    assert.doesNotMatch(render([current], other), /上次没通过|上次的结果/)
  }
})

test('两版同时复测按方案匹配，找不到对应版本时才使用单版历史', () => {
  const reports = [report('A', [check('fail', 'a', 'jobs-filter')]), report('B', [check('pass', 'b', 'jobs-filter')])]
  const priorReports = [report('B', [check('fail', 'b', 'jobs-filter')], 'c'), report('A', [check('fail', 'a', 'jobs-filter')], 'd')]
  for (const history of [priorReports, priorReports.slice(0, 1)]) {
    const html = renderToStaticMarkup(createElement(CheckReport, {reports, priorReports: history, previous: priorReports[1]}))
    assert.match(html, /建议先试方案 B/)
    assert.match(html, /方案 A · 上次没通过的 1 项，这次有 1 项仍有问题/)
    assert.match(html, /方案 B · 上次没通过的 1 项，这次有 1 项通过/)
  }
})

test('项目少带两个测试文件时只统计工作台检查，不把两个文件折算成两项失败', () => {
  const testInventory = {status:'missing' as const, missingCount:2, samples:['tests/test_web.py','tests/test_llm.py']}
  const reports = [report('A', [check('pass','page.html','jobs-search')])]
  for (const applied of [true,false]) {
    const html = renderToStaticMarkup(createElement(CheckReport,{reports, applied, testInventory}))
    assert.match(html, /原项目现在有 2 个测试文件.*起始版本.*没有自动复制.*tests\/test_web.py.*tests\/test_llm.py/)
    assert.match(html,/1 项通过/)
    assert.doesNotMatch(html,/建议先试方案 A|2 项没通过|2 项没测到|data-tone="ok"/)
    if (applied) assert.match(html,/试过的操作都正常，项目自带的测试还要单独确认.*当时用到原项目的方案 A/)
  }
})

test('检查不全也保留原有问题和审查意见，项目文件清单齐全不表示已运行全部测试', () => {
  const reports = [report('A',[check('fail','page.html','jobs-filter')])]
  const testInventory = {status:'unknown' as const, missingCount:0,samples:[]}
  const issue = renderToStaticMarkup(createElement(CheckReport,{reports,testInventory,review:'changes'}))
  assert.match(issue,/建议先解决 B 找到的问题.*无法确认副本是否包含原项目的全部测试.*1 项没通过/)
  assert.doesNotMatch(issue,/0 个测试文件|数据正常|data-tone="ok"/)
  const applied = renderToStaticMarkup(createElement(CheckReport,{reports,applied:true,testInventory}))
  assert.match(applied,/已用的这版还有问题.*无法确认副本是否包含原项目的全部测试/)
  const complete = renderToStaticMarkup(createElement(CheckReport,{reports,
    testInventory:{status:'complete',missingCount:0,samples:[]}}))
  assert.match(complete,/只统计工作台的自动检查/)
  assert.doesNotMatch(complete,/全部测试通过|没能核对全部测试文件/)
})
