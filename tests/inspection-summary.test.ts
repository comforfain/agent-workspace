import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkVersion, type LocalReport} from '../shared/local-checks.ts'
import {inspectionSummary, operationSummary, inspectionFocus} from '../web/inspection-summary.ts'

type Check = LocalReport['checks'][number]
function check(file: string, id: string, status: Check['status'], unverified = false): Check {
  return {file, id, status, unverified, label: '同名项', detail: '内部详情'}
}
function report(...checks: Check[]): LocalReport {
  return {version: checkVersion, slot: 'A', snapshotHash: 'demo', checkedAt: '2026-12-15T00:00:00Z', checks}
}

test('优先说明上次有问题的操作这次表现如何，按同版、同文件和检查编号核实', () => {
  const list = {...check('a','jobs-list','pass'),label:'任务列表',detail:'6 条示例任务都能看到。'}
  const filter = {...check('a','jobs-filter','pass'),label:'组合筛选',detail:'状态、类型和搜索词可以一起用。'}
  const before = {...report({...filter,status:'fail'}),snapshotHash:'before'}
  const current = report(list,filter)
  assert.deepEqual(inspectionFocus(current,[before]).example, {name:'组合筛选',detail:filter.detail,retested:true})
  for (const other of [{slot:'B'},{version:0},{snapshotHash:current.snapshotHash}]) {
    const focus = inspectionFocus(current,[{...before,...other}])
    assert.equal(focus.example?.retested,false)
    assert.equal(focus.gap,undefined)
  }
  for (const checks of [[list],[list,{...filter,file:'b'}],[filter,filter],[{...filter,unverified:true}]]) {
    const focus = inspectionFocus(report(...checks),[before])
    assert.equal(focus.gap,'组合筛选')
    assert.equal(focus.example,undefined)
  }
})

test('只有通过的功能才摘出具体表现，文件、失败、未验证、路径和原始日志不作成功示例', () => {
  const good = {...check('a','jobs-list','pass'),label:'任务列表',detail:'6 条示例任务都能看到。'}
  assert.equal(inspectionFocus(report(good)).example?.detail,good.detail)
  for (const patch of [{id:'syntax'},{status:'skip' as const},{status:'fail' as const},{unverified:true},
    {detail:'运行 npm test 正常。'},{detail:'C:\\private\\index.html'},{detail:'<b>通过</b>'},{detail:'正文\n日志。'}]) {
    assert.equal(inspectionFocus(report({...good,...patch})).example,undefined)
  }
  assert.equal(inspectionFocus(report(good,{...good,file:'b',status:'fail'})).example,undefined)
})

test('操作摘要只用功能名称，先报问题和遗漏，再报明确试过的项目', () => {
  const local = report(
    {...check('data.json','syntax','fail'),label:'JSON 格式'},
    {...check('task-count.mjs','markdown-count','pass'),label:'统计 Markdown 任务'},
    {...check('private/page.html','jobs-reset','pass',true),label:'清空筛选'},
    {...check('private/page.html','jobs-filter','fail'),label:'组合筛选',fix:'内部修复建议'},
  )
  assert.equal(operationSummary(local),'组合筛选没通过，清空筛选没测到，统计 Markdown 任务通过。')
  assert.equal(operationSummary(report(check('a','syntax','pass'))),undefined)
  assert.equal(operationSummary(report()),undefined)
  assert.equal(operationSummary({...local,version:checkVersion-1}),undefined)
  assert.equal(operationSummary({...local,snapshotHash:''}),undefined)
  for (const label of ['', 'detail.log', 'a/b', '命令\n下一行', '任务'.repeat(20)]) {
    assert.equal(operationSummary(report(check('a','jobs-list','pass'),{...check('b','jobs-reset','fail'),label})),undefined)
  }
})

test('同名操作有未覆盖或失败时不能报通过，优先级与检查顺序无关', () => {
  const checks = [check('a','jobs-list','pass'),check('b','jobs-list','skip'),check('c','jobs-list','fail',true)]
  assert.equal(operationSummary(report(checks[0],checks[0])),'同名项通过。')
  for (const pair of [[checks[0],checks[1]],[checks[1],checks[0]]]) {
    assert.equal(operationSummary(report(...pair)),'同名项没测到。')
  }
  assert.equal(operationSummary(report(...checks)),'同名项没通过。')
  assert.equal(operationSummary(report(...checks.toReversed())),'同名项没通过。')
})

test('最多列三个名称，省略项也按不同操作说明结果', () => {
  const checks = ['任务列表','搜索任务','组合筛选','清空筛选','运行演示','旧结果晚到'].map((label,i) =>
    ({...check('a','jobs-'+i, i < 4 ? 'fail' : i === 4 ? 'skip' : 'pass'),label}))
  assert.equal(operationSummary(report(...checks,checks[0])),
    '任务列表、搜索任务、组合筛选没通过。另有 1 项没通过、1 项没测到、1 项通过。')
})

test('先报失败和遗漏，再报通过，只给出统计和检查范围', () => {
  const result = inspectionSummary(report(
    check('a.js', 'syntax', 'pass'), check('b.js', 'syntax', 'skip'), check('c.js', 'syntax', 'fail'),
    check('a.html', 'jobs-filter', 'pass'), check('b.html', 'jobs-search', 'skip'), check('x.css', 'style', 'pass'),
  ))
  assert.deepEqual(result, {summary: '1 项没通过，2 项没测到，3 项通过。用示例试过部分功能。'})
  for (const id of ['jobs-filter', 'markdown-count']) {
    assert.equal(inspectionSummary(report(check('a', id, 'fail'))).summary, '1 项没通过。用示例试过部分功能。')
  }
})

test('跳过的操作不算试过，只有文件检查、全跳过、空报告分别说明', () => {
  assert.deepEqual(inspectionSummary(report()), {summary: '没有检查记录。'})
  assert.equal(inspectionSummary(report(check('b', 'jobs-filter', 'skip'))).summary, '1 项没测到。没有完成检查。')
  assert.equal(inspectionSummary(report(check('b', 'syntax', 'pass'))).summary, '1 项通过。只检查了文件。')
  const skipped = check('b', 'jobs-filter', 'skip')
  const earlier = report(skipped, check('x', 'syntax', 'pass'))
  assert.deepEqual(inspectionSummary(report(skipped, check('b', 'syntax', 'fail')), earlier),
    {summary: '1 项没通过，1 项没测到。只检查了文件。'})
})

test('对照上次的失败和未核实项目，同名不同文件、改名、改检查编号和缺项都不能当成修复', () => {
  const previous = report(check('a', 'x', 'fail'), check('b', 'x', 'skip', true), check('c', 'x', 'fail'),
    check('d', 'x', 'fail'), check('e', 'y', 'fail'), check('f', 'z', 'skip'))
  const current = report(check('a', 'x', 'fail'), check('b', 'x', 'pass'), check('new-c', 'x', 'pass'),
    check('d', 'other', 'pass'), check('f', 'z', 'pass'), check('new', 'z', 'fail'))
  assert.equal(inspectionSummary(current, previous).followUp, '上次的 5 项问题，这次有 1 项通过，1 项仍有问题，3 项没测到。')
  assert.equal(inspectionSummary(report(), previous).followUp, '上次的 5 项问题，这次有 5 项没测到。')
})

test('两边任一边的记录重复或缺少标识，不能把旧问题算成通过', () => {
  const bad = check('a', 'x', 'fail')
  const ok = check('a', 'x', 'pass')
  const missing = '上次没通过的 1 项，这次有 1 项没测到。'
  for (const checks of [[ok, bad], [bad, ok], [ok, ok], [{...ok, unverified: true}], [check('a', 'x', 'skip')]]) {
    assert.equal(inspectionSummary(report(...checks), report(bad)).followUp, missing)
  }
  assert.equal(inspectionSummary(report(ok), report(bad, ok)).followUp, missing)
  assert.equal(inspectionSummary(report(ok), report(bad, bad)).followUp, '上次没通过的 2 项，这次有 2 项没测到。')
  for (const id of [{id:''}, {file:''}]) {
    assert.equal(inspectionSummary(report({...ok,...id}), report({...bad,...id})).followUp, missing)
  }
})

test('只有旧失败项时，沿用原检查面板的文案', () => {
  const previous = report(...['a', 'b', 'c'].map(file => check(file, 'x', 'fail')))
  const current = report(check('a','x','pass'), check('b','x','fail'))
  assert.equal(inspectionSummary(current, previous).followUp, '上次没通过的 3 项，这次有 1 项通过，1 项仍有问题，1 项没测到。')
})
