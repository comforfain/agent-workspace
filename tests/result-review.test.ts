import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {checkVersion} from '../shared/local-checks.ts'
import type {Recheck, ResultOption} from '../web/result-review.tsx'
import {resultVerdict} from '../web/result-verdict.ts'
import {loadComponent} from './render-component.ts'
import {composeRepair,repairItems,repairContent} from '../web/repair-plan.ts'

const {beforeAdoption, checkResult, checkVersions, ReviewSummary, ReviewPicker, reviewKey} = await loadComponent<typeof import('../web/result-review.tsx')>('web/result-review.tsx')
const repairDraft = (...args:Parameters<typeof repairItems>) => composeRepair(repairItems(...args))
const {CheckReport} = await loadComponent<typeof import('../web/check-report.tsx')>('web/check-report.tsx')
const {ProjectTests} = await loadComponent<typeof import('../web/project-tests.tsx')>('web/project-tests.tsx')
const option:ResultOption = {slot:'B',target:{mode:'competition',taskId:'task',candidateId:'b',executionId:'e',snapshotHash:'a'.repeat(64)}}
const fresh:Recheck = {
  testInventory:{status:'complete', missingCount:0, samples:[]},
  report:{version:checkVersion,slot:'B',snapshotHash:option.target.snapshotHash,checkedAt:'2026-12-15T00:02:30Z',
    checks:[{id:'jobs-search',label:'搜索',detail:'找到了预期任务',status:'pass',file:'index.html'}]},
}
const stop = () => assert.fail('首次显示不能运行任务或选择方案')
const a:ResultOption = {slot:'A',target:{...option.target,candidateId:'a',executionId:'e-a',snapshotHash:'b'.repeat(64)}}
const inputs = [a,option].map(o => ({slot:o.slot,hash:o.target.snapshotHash}))

test('只回看同一份副本的验收，复查开始、失败或完成后不再回退', () => {
  const {slot,target} = option
  const key = reviewKey(slot,target)
  const results = {[key]:fresh}
  assert.equal(beforeAdoption(results,slot,target),fresh.report)
  assert.equal(beforeAdoption(results,'A',target),undefined)
  for (const change of [{taskId:'other'},{executionId:'next'},{snapshotHash:'other'},{candidateId:'other'}]) {
    assert.equal(beforeAdoption(results,slot,{...target,...change}),undefined)
  }
  const wrong = {...fresh,report:{...fresh.report,slot:'A'}}
  for (const entry of [{error:'断线'},{phase:'checking' as const},wrong]) {
    assert.equal(beforeAdoption({[key]:entry},slot,target),undefined)
  }
  for (const entry of [{phase:'checking' as const},{error:'检查失败'},fresh]) {
    assert.equal(beforeAdoption({...results,[reviewKey(slot,target,'merged')]:entry},slot,target),undefined)
  }
})

test('采用后标明副本验收来源，复查时不混入旧的时间和通过结论', () => {
  const render = (change:Partial<Parameters<typeof ReviewSummary>[0]> = {}) =>
    renderToStaticMarkup(createElement(ReviewSummary,{slot:'B',applied:true,verified:false,copyReviewed:true,
      disabled:false,checking:false,local:fresh.report,inventory:fresh.testInventory,supplemented:false,
      verdict:{tone:'ok',headline:'试过的功能都正常',detail:'结果只针对当时采用的版本。',repair:[]},start:stop,...change}))
  assert.match(render(),/采用前的副本验收.*dateTime="2026-12-15T00:02:30Z"/)
  assert.doesNotMatch(render(),/结果只针对当时采用|上次检查通过了|本次验收|data-tone="ok"/)
  assert.match(render({copyReviewed:false}),/采用前的自动检查/)
  for (const change of [{error:'读取失败'},{checking:true}]) {
    assert.doesNotMatch(render(change),/采用前的副本验收|dateTime=|1 项通过/)
  }
  const updated = render({verified:true,local:{...fresh.report,checkedAt:'2026-12-15T01:00:00Z'}})
  assert.match(updated,/本次验收.*dateTime="2026-12-15T01:00:00Z"/)
  assert.doesNotMatch(updated,/采用前的副本验收|00:02:30Z/)
})

test('验收摘要与明细都不把未核实操作报成通过，同名操作仅在全部核实时列出', () => {
  const search = fresh.report.checks[0]
  const unchecked = {...search,label:' 搜索 ',unverified:true,file:'other.html',detail:'未能检查搜索。'}
  const clear = {...search,id:'jobs-reset',label:'清空筛选'}
  const render = (checks:Recheck['report']['checks']) => {
    const local = {...fresh.report,checks}
    const verdict = resultVerdict({slot:local.slot,hash:local.snapshotHash,local,inventory:fresh.testInventory})
    return renderToStaticMarkup(createElement(ReviewSummary,{slot:local.slot,applied:false,verified:true,disabled:false,
      checking:false,local,inventory:fresh.testInventory,supplemented:false,verdict,start:stop}))
  }
  const html = render([unchecked])
  assert.match(html,/上次的问题还没核实.*1 项没测到/)
  assert.doesNotMatch(html,/已通过的操作有|data-check="pass"|data-tone="ok"/)
  for (const items of [[unchecked,search,clear],[clear,search,unchecked]]) {
    const mixed = render(items)
    assert.match(mixed,/已通过的操作有清空筛选。.*2 项通过.*1 项没测到/)
    assert.doesNotMatch(mixed,/已通过的操作有[^。]*搜索/)
  }
  assert.match(render([search,{...unchecked,status:'fail'},clear]),/已通过的操作有清空筛选。.*1 项没通过/)
})

test('一起验收只依次发两次本机请求，不替用户选版，A 出错不重发或覆盖 B', async () => {
  const events:string[] = []
  const calls:unknown[] = []
  let active = 0
  await checkVersions([a,option],new AbortController().signal,(item,result) => {
    const tag = 'phase' in result ? result.phase : 'error' in result ? 'error' : result.report.slot
    events.push(item.slot+'-'+tag)
  },async (url,body) => {
    assert.equal(active++,0)
    calls.push([url,body])
    await Promise.resolve()
    active--
    if (calls.length === 1) throw new Error('方案 A 已改变')
    return fresh
  })
  assert.deepEqual(calls,[a,option].map(o => ['/tasks/task/result-check',{...o.target,slot:o.slot,confirm:true}]))
  assert.deepEqual(events,['A-waiting','B-waiting','A-checking','A-error','B-checking','B-B'])
  assert.notEqual(reviewKey('B',option.target),reviewKey('B',option.target,'merged'))
  assert.notEqual(reviewKey('B',option.target),reviewKey('B',{...option.target, executionId:'new'}))
})

test('验收中离开页面，迟到的 A 不落入结果，也不再发起 B', async () => {
  const control = new AbortController()
  let calls = 0
  await checkVersions([a,option],control.signal,(_item,result) => assert.ok('phase' in result),async () => {
    calls++
    control.abort()
    return fresh
  })
  assert.equal(calls,1)
})

test('一键验收只提交一次指定的版本，不启动项目补测、修改或模型请求', async () => {
  const calls:unknown[] = []
  const signal = new AbortController().signal
  const value = await checkResult(option, signal, async (url,body,s) => {
    calls.push([url,body,s])
    return fresh
  })
  assert.deepEqual(calls,[['/tasks/task/result-check',{...option.target,slot:'B',confirm:true},signal]])
  assert.equal(value,fresh)
  await assert.rejects(checkResult(option, signal, async () => {throw Error('断开连接')}),/断开连接/)
})

test('切换后迟到的回执、错误版本、空报告和不一致的清单不能用于验收', async () => {
  for (const bad of [{slot:'A'}, {snapshotHash:'old'}, {version:0}, {checks:[]}, {checkedAt:'?'},
    {checks:[{...fresh.report.checks[0],status:'bad'}]}]) {
    await assert.rejects(checkResult(option, new AbortController().signal, async () =>
      ({...fresh,report:{...fresh.report,...bad}} as Recheck)),/对不上/)
  }
  await assert.rejects(checkResult(option,new AbortController().signal,async () =>
    ({...fresh,testInventory:{...fresh.testInventory,missingCount:2}})),/对不上/)
  const controller = new AbortController()
  await assert.rejects(checkResult(option,controller.signal, async () => {
    controller.abort()
    return fresh
  }), {name:'AbortError'})
})

test('待验收、需要重验和建议先试分开标记，不能把重验当成推荐', () => {
  const [one,two] = inputs.map(({slot,hash},index) => ({slot,hash,inventory:fresh.testInventory,
    fresh:{...fresh.report,slot,snapshotHash:hash,checks:[{...fresh.report.checks[0],id:'markdown-count',
      status:index ? 'fail' as const : 'pass' as const}]}}))
  const picker = (second:Parameters<typeof ReviewPicker>[0]['inputs'][number]) =>
    renderToStaticMarkup(createElement(ReviewPicker,{inputs:[one,second],start:stop,selected:'',disabled:false,choose:stop}))
  assert.match(picker(two),/方案 A<span data-purpose="try">建议先试/)
  assert.match(picker(inputs[1]),/方案 B<span data-purpose="check">待验收/)
  const retry = picker({...two,error:'版本已变'})
  assert.match(retry,/方案 B<span data-purpose="retry">需要重验/)
  assert.doesNotMatch(retry,/建议先试|建议先看/)
  const waiting = picker({...two,waiting:true})
  assert.match(waiting,/disabled="".*等待验收.*方案 B.*等待验收.*上一版完成后开始/)
  assert.doesNotMatch(waiting,/建议先试|没通过|重新验收两版/)
})

test('两版分别显示我的试用和自动检查，旧记录、等待验收时也保留手动标记', () => {
  const picker = (second:Partial<Parameters<typeof ReviewPicker>[0]['inputs'][number]>) =>
    renderToStaticMarkup(createElement(ReviewPicker,{
      inputs:[{...inputs[0],trial:'ok'},{...inputs[1],trial:'issue',...second}],
      start:stop,selected:'B',disabled:false,choose:stop,
    }))
  const html = picker({previous:fresh.report})
  assert.match(html,/试用.*方案 B.*问题/)
  assert.match(html,/data-tone="neutral".*方案 A.*我试过，正常.*还没验收/)
  assert.match(html,/data-tone="warn".*方案 B.*我试出了问题.*自动检查.*正常.*上次检查/)
  assert.doesNotMatch(html,/建议先试|想先检查哪一版|data-tone="ok"/)
  assert.match(picker({waiting:true}),/我试出了问题.*等待验收/)
  assert.match(picker({error:'失败'}),/需要重验.*我试出了问题.*请重新验收/)
})

test('首屏已有改动和检查范围时，下面保留切换和验收，出错时恢复具体原因', () => {
  const props = {inputs,start:stop,selected:'B',disabled:false,choose:stop,hasOverview:true}
  const html = renderToStaticMarkup(createElement(ReviewPicker,{...props,inputs:[inputs[0],{...inputs[1],preview:'issue'}]}))
  assert.match(html,/review-switch.*方案 A.*aria-pressed="true".*方案 B.*待核实.*验收两版.*不会改原项目/)
  assert.doesNotMatch(html,/review-option-result|想先检查哪一版|建议先试/)
  const error = renderToStaticMarkup(createElement(ReviewPicker,{...props,inputs:[inputs[0],{...inputs[1],error:'版本已变'}]}))
  assert.match(error,/请重新验收方案 B.*需要重验/)
  assert.doesNotMatch(error,/review-switch/)
})

test('多版切换不暗示已采用，验收中或失败时不显示上次的绿色结论', () => {
  const picker = renderToStaticMarkup(createElement(ReviewPicker,{inputs, start:stop,
    selected:'B',disabled:false,choose:stop}))
  assert.match(picker,/验收两版.*不会改原项目.*aria-pressed="false".*方案 A.*aria-pressed="true".*方案 B/)
  const older = renderToStaticMarkup(createElement(ReviewPicker,{inputs,selected:'',disabled:false,choose:stop}))
  assert.doesNotMatch(older,/aria-describedby="compare-scope"|aria-pressed="true"/)
  const partial = renderToStaticMarkup(createElement(ReviewPicker,{inputs:[{...inputs[0],checking:true},{...inputs[1],waiting:true}],
    selected:'',disabled:true,choose:stop,start:stop}))
  assert.match(partial,/正在验收方案 A.*等待验收/)
  assert.doesNotMatch(partial,/上次检查|data-tone="ok"/)
  const render = (update:Partial<Parameters<typeof ReviewSummary>[0]> = {}) =>
    renderToStaticMarkup(createElement(ReviewSummary,{slot:'B',applied:false,verified:false,disabled:false,checking:false,
      local:fresh.report,inventory:fresh.testInventory,supplemented:false,verdict:{tone:'ok',headline:'试过的功能都正常',
        detail:'只代表本次操作。',repair:[]},start:stop,...update}))
  assert.match(render(),/验收方案 B.*一键验收.*项目自带的测试只读取已有结果.*上次检查.*1 项通过/)
  assert.match(render(),/已通过的操作有搜索。/)
  const mixed = {...fresh.report,checks:[...fresh.report.checks,{...fresh.report.checks[0],file:'other.html',status:'skip' as const}]}
  assert.doesNotMatch(render({local:mixed}),/已通过的操作有搜索/)
  assert.match(render({applied:true,verified:true}),/当时采用的版本.*重新验收.*本次验收/)
  const waiting = render({waiting:true,verified:true})
  assert.match(waiting,/disabled="".*等待验收.*上一版完成后开始/)
  assert.doesNotMatch(waiting,/正在验收|正在核对|本次验收|试过的功能都正常|1 项通过|data-tone="ok"/)
  for (const html of [render({checking:true}),render({error:'文件已变'})]) {
    assert.doesNotMatch(html,/试过的功能都正常|1 项通过|data-tone="ok"/)
  }
})

test('更新页面后服务尚未重启时，保留检查记录，不把历史通过当作新验收，也不显示无效按钮', () => {
  const html = renderToStaticMarkup(createElement(ReviewSummary, {
    slot:'B', applied:false, verified:false, disabled:false, checking:false, local:fresh.report,
    inventory:fresh.testInventory, supplemented:false, verdict:{tone:'ok', headline:'试过的功能都正常',
      detail:'可以试一下。', repair:[]}, start:undefined,
  }))
  assert.match(html,/方案 B 的检查记录.*下次启动新版工作台.*上次检查.*1 项通过/)
  assert.doesNotMatch(html,/<button|本次验收|data-tone="ok"|点「一键验收」/)
  assert.match(html,/上次检查通过/)
  const warning = renderToStaticMarkup(createElement(ReviewSummary, {
    slot:'B', applied:true, verified:false, disabled:false, checking:false, local:fresh.report,
    inventory:fresh.testInventory, supplemented:false, verdict:{tone:'warn', headline:'B 建议修改这版',
      detail:'先修好再复测。', repair:['检查搜索']}, start:undefined,
  }))
  assert.match(warning,/data-tone="warn".*当时采用.*已有记录 · B 建议修改这版/)
})

test('选版前不把文件报告当采用建议，单版补测内嵌时保留数据和按钮，不给出第二个结论', () => {
  const overview = renderToStaticMarkup(createElement(CheckReport,{
    overview:true, reports:[fresh.report,{...fresh.report,slot:'A',checks:[{...fresh.report.checks[0],status:'fail'}]}],
    testInventory:fresh.testInventory,
  }))
  assert.match(overview,/之前的本机检查.*方案 B.*方案 A/)
  assert.doesNotMatch(overview,/建议先试|建议使用|不用再/)
  const tests = renderToStaticMarkup(createElement(ProjectTests,{
    slot:'B', local:fresh.report, embedded:true, missing:2, disabled:false, confirm:stop, refresh:stop,
    state:{status:'done',snapshotHash:option.target.snapshotHash,extra:2,planId:'example',
      report:{total:128,failed:0,skipped:0,files:13,checkedAt:fresh.report.checkedAt}},
  }))
  assert.match(tests,/128 项通过.*重新补测/)
  assert.doesNotMatch(tests,/建议使用|可以继续用|project-test-verdict/)
})

test('补测单独失败或 B 提出问题时能生成可编辑的修复要求，不夹带路径', () => {
  const text = repairDraft(undefined,['旧列表晚到时不能覆盖新结果。'],[
    {file:'D:/private/sample.html',problem:'搜索会清空列表。',fix:'保留已选条件。'}])
  assert.match(text,/旧列表晚到.*\n2\. B 提醒，搜索会清空列表。 保留已选条件。/)
  assert.doesNotMatch(text,/private/)
  assert.equal(repairDraft(fresh.report),'')
  assert.equal(repairDraft({...fresh.report,version:0,checks:[{...fresh.report.checks[0],status:'fail'}]}),'')
  const long = repairContent(repairItems(undefined,['A'.repeat(2100)]),{excluded:[]},2000)
  assert.ok(long.text.includes('A'.repeat(2100)))
  assert.equal(long.ready,false)
})
