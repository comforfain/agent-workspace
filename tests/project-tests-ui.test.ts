import assert from 'node:assert/strict'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {test} from 'node:test'
import {setImmediate as flush} from 'node:timers/promises'
import type {ProjectTestState} from '../shared/project-tests.ts'
import type {PageTestState} from '../shared/page-tests.ts'
import type {LocalReport} from '../shared/local-checks.ts'
import {loadComponent} from './render-component.ts'

const {ProjectTests, TestPermission, watchProjectTests, watchPageTests} =
  await loadComponent<typeof import('../web/project-tests.tsx')>('web/project-tests.tsx')
const {CheckReport} = await loadComponent<typeof import('../web/check-report.tsx')>('web/check-report.tsx')
const snapshotHash = 'b'.repeat(64)
const planId = 'c'.repeat(64)
const path = '/tasks/task/project-tests/A'
const read = path + '?snapshotHash=' + snapshotHash
const ready: ProjectTestState = {status:'ready', snapshotHash, planId, extra:2}
const report = {total:128, failed:0, skipped:0, files:13, checkedAt:'2026-12-14T06:00:00Z'}
const done: ProjectTestState = {...ready, status:'done', report}
const pagePath = '/tasks/task/page-tests/A'
const pageRead = pagePath + '?snapshotHash=' + snapshotHash
const pageReady: PageTestState = {status:'ready', snapshotHash, planId}
const pageReport = {progress:'pass' as const,staleList:'pass' as const,checkedAt:report.checkedAt}
const pageDone: PageTestState = {...pageReady,status:'done',report:pageReport}
const local: LocalReport = {
  slot:'A', snapshotHash, checkedAt:report.checkedAt, version:1,
  checks:[{id:'jobs-search', label:'查找任务', status:'pass', detail:'能找到任务', file:'index.html'}],
}
const stop = () => assert.fail('展示页面不能自动提交')
const page = (state: PageTestState) => ({state,confirm:stop,refresh:stop})

function render(state: ProjectTestState | undefined, change: Partial<Parameters<typeof ProjectTests>[0]> = {}) {
  return renderToStaticMarkup(createElement(ProjectTests, {
    slot:'A', state, local, missing:2, disabled:false, refresh:stop, confirm:stop, ...change,
  }))
}

test('只按确认过的计划发一次启动请求，补测进行中只查询，完成后停止轮询', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const calls: [string,unknown][] = []
  const states: string[] = []
  const watcher = watchProjectTests(path, snapshotHash, s => states.push(s.status), async (url, body) => {
    calls.push([url,body])
    if (calls.length === 1) return ready
    return calls.length < 4 ? {...ready,status:'running'} : done
  })
  watcher.confirm()
  await flush()
  assert.deepEqual(calls,[[read,undefined]])
  watcher.confirm()
  watcher.confirm()
  await flush()
  watcher.confirm()
  assert.deepEqual(calls[1],[path, {confirm:true,snapshotHash,planId}])
  t.mock.timers.tick(1499)
  assert.equal(calls.length,2)
  t.mock.timers.tick(1)
  await flush()
  t.mock.timers.tick(1500)
  await flush()
  t.mock.timers.tick(15000)
  assert.deepEqual(calls.slice(2),[[read,undefined],[read,undefined]])
  assert.equal(states.at(-1),'done')
  watcher.stop()
})

test('刷新后恢复轮询，切换任务后晚到的报告和旧定时器全部丢弃', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let calls = 0
  const states: string[] = []
  const watcher = watchProjectTests(path, snapshotHash, s => states.push(s.status), async (url, body) => {
    assert.equal(url,read)
    assert.equal(body,undefined)
    return ++calls === 1 ? {...ready,status:'running'} : done
  })
  await flush()
  assert.equal(states.at(-1),'running')
  t.mock.timers.tick(1500)
  watcher.stop()
  await flush()
  t.mock.timers.tick(30000)
  assert.equal(calls,2)
  assert.equal(states.at(-1),'running')
})

test('启动失去响应后不自动重发，只有手动查询才能恢复', async () => {
  const states: string[] = []
  const calls: string[] = []
  const watcher = watchProjectTests(path,snapshotHash,s => states.push(s.status),async (url, body) => {
    calls.push(url)
    if (body) throw Error('SECRET')
    return calls.length === 1 ? ready : done
  })
  await flush()
  watcher.confirm()
  await flush()
  assert.equal(states.at(-1),'offline')
  watcher.confirm()
  watcher.refresh()
  await flush()
  assert.deepEqual(calls,[read,path,read])
  assert.equal(states.at(-1),'done')
  watcher.stop()
})

test('旧快照、缺计划与不合法统计一律不能运行或报成功', async () => {
  for (const data of [{...done,snapshotHash:'old'}, {...ready,planId:undefined},
    {...done,report:{...report,total:0}}, {...done,report:{...report,skipped:91,failed:80}}]) {
    const states: string[] = []
    let calls = 0
    const watcher = watchProjectTests(path,snapshotHash,s => states.push(s.status),async () => {calls++; return data})
    await flush()
    watcher.confirm()
    assert.ok(!states.includes('done'))
    assert.equal(calls,1)
    watcher.stop()
  }
})

test('开始前说明启动条件、敏感文件与隔离范围，失败可再确认，受阻只允许重新查看', () => {
  assert.match(render(ready), /漏掉的 2 个文件.*自动补测/)
  assert.doesNotMatch(render(ready), /确认并补测/)
  const permission = renderToStaticMarkup(createElement(TestPermission, {
    slot:'A', extra:2, disabled:false, confirm:stop, cancel:stop,
  }))
  assert.match(permission,/信任方案 A.*Docker.*敏感信息.*代码能读到.*断网.*不挂载.*不会改原文件.*不发给 AI.*清除容器.*确认并补测.*取消/)
  assert.match(render({...ready,status:'error',message:'超时'}), /超时.*重新补测/)
  const blocked = render({...ready,status:'blocked',message:'文件不适配'})
  assert.match(blocked,/文件不适配.*重新查看/)
  assert.doesNotMatch(blocked,/重新补测|确认并补测/)
  assert.doesNotMatch(render({...ready,planId:undefined}),/自动补测/)
})

test('补测只说明当前方案的 Python 结果，失败、跳过、缺项、审查疑问或原报告问题均不能推荐使用', () => {
  const html = render(done)
  assert.match(html,/建议使用方案 A.*128 项通过.*0 项没通过.*0 项跳过.*Python unittest.*13 个测试文件.*未运行 JavaScript/)
  assert.doesNotMatch(html,/129 项|全部功能|放心使用/)
  assert.match(render(done,{applied:true}),/可以继续用/)
  const failure = render({...done,report:{...report,failed:3,skipped:1}})
  assert.match(failure,/先修复.*124 项通过.*3 项没通过.*1 项跳过/)
  for (const view of [failure,render({...done,report:{...report,skipped:1}}), render(done,{missing:3}),
    render(done,{caution:true}), render(done,{local:undefined}), render(done,{local:{...local,snapshotHash:'old'}}),
    render(done,{local:{...local,slot:'B'}}),render(done,{local:{...local,checks:[{...local.checks[0],status:'fail'}]}})]) {
    assert.doesNotMatch(view,/建议使用|可以继续用/)
  }
})

test('补测完成后旧提示不再要求补测，自动检查与审查的问题仍显示', () => {
  const testInventory = {status:'missing' as const, missingCount:2, samples:['tests/test_web.py','tests/test_llm.py']}
  for (const applied of [false,true]) {
    const html = renderToStaticMarkup(createElement(CheckReport,{reports:[local],applied,testInventory,supplemented:true}))
    assert.match(html,/试过的操作都正常.*原先漏掉的 2 个测试文件.*1 项通过/)
    assert.doesNotMatch(html,/建议补测|单独确认|建议先试方案|没带进副本/)
  }
  const issue = {...local,checks:[{...local.checks[0],status:'fail' as const}]}
  const html = renderToStaticMarkup(createElement(CheckReport,{reports:[issue],review:'changes',testInventory,supplemented:true}))
  assert.match(html,/建议先解决 B 找到的问题.*1 项没通过/)
})

test('网页脚本检查只在明确点击后启动一次，轮询不会重跑 Python', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const states: string[] = []
  const calls: [string, unknown][] = []
  const watcher = watchPageTests(pagePath, snapshotHash, state => states.push(state.status), async (url, body) => {
    calls.push([url, body])
    if (body) return {...pageReady, status:'running'}
    return calls.length === 1 ? pageReady : pageDone
  })
  await flush()
  assert.deepEqual(calls,[[pageRead,undefined]])
  watcher.confirm()
  watcher.confirm()
  await flush()
  assert.equal(states.at(-1),'running')
  t.mock.timers.tick(1500)
  await flush()
  assert.equal(states.at(-1),'done')
  t.mock.timers.tick(10000)
  await flush()
  assert.deepEqual(calls,[[pageRead,undefined],[pagePath,{confirm:true,snapshotHash,planId}],[pageRead,undefined]])
  watcher.stop()
})

test('页面脚本的旧报告、空报告、未知检查结果和拆卸后的回包不得当作成功', async () => {
  for (const data of [{...pageDone,snapshotHash:'older'}, {...pageDone,report:undefined},
    {...pageDone,report:{...pageReport,staleList:'invalid'} as unknown as typeof pageReport}]) {
    const states: string[] = []
    const watcher = watchPageTests(pagePath,snapshotHash,s => states.push(s.status),async () => data)
    await flush()
    assert.ok(!states.includes('done'))
    watcher.stop()
  }
  const response = Promise.withResolvers<PageTestState>()
  const states: string[] = []
  const watcher = watchPageTests(pagePath,snapshotHash,s => states.push(s.status),() => response.promise)
  watcher.stop()
  response.resolve(pageDone)
  await flush()
  assert.deepEqual(states,['checking'])
})

test('项目脚本和 Python 分开列出，不把页面两种情况混算到 128 项测试里', () => {
  const ready = render(done,{page:page(pageReady)})
  assert.match(ready,/128 项通过.*网页脚本检查.*本机隔离运行，不联网、不改项目.*检查网页脚本/)
  assert.doesNotMatch(ready,/建议使用|可以继续用|未运行 JavaScript/)
  const html = render(done,{page:page(pageDone),applied:true})
  assert.match(html,/可以继续用.*128 项通过.*列表加载慢时仍能显示进度.*通过.*旧列表晚到时不会覆盖新结果.*通过.*重新检查网页脚本/)
  assert.doesNotMatch(html,/130 项通过|未运行 JavaScript/)
  const noPython = render(undefined,{missing:0,page:page(pageDone)})
  assert.match(noPython,/建议使用方案 A.*网页脚本检查/)
  assert.doesNotMatch(noPython,/Python 测试|自动补测|128 项通过/)
  const unavailable = page({...pageReady,status:'none'})
  assert.equal(render(undefined,{page:unavailable}),'')
  assert.match(render(done,{page:unavailable}),/建议使用方案 A/)
})

test('仅有部分报告时不推荐，旧建议不会与脚本失败、漏测和审查疑问冲突', () => {
  const failure = page({...pageDone,report:{...pageReport,staleList:'fail'}})
  const partial = page({...pageDone,report:{...pageReport,progress:'unknown'}})
  assert.match(render(done,{page:failure}),/网页脚本检查没通过.*旧列表晚到时不会覆盖新结果.*没通过/)
  assert.match(render(done,{page:partial}),/没测到.*列表加载慢时仍能显示进度.*没测到/)
  const views = [render(done,{page:failure}),render(done,{page:partial}),render(ready,{page:page(pageDone)}),
    render(done,{page:page({...pageReady,status:'blocked'})}), render(done,{page:page({...pageReady,status:'error'})}),
    render(done,{page:page({...pageDone,snapshotHash:'old'})}),render(done,{page:page(pageDone),caution:true}),
    render(undefined,{page:page(pageDone),inventoryUnknown:true}),render({...done,report:{...report,failed:1}},{page:page(pageDone)})]
  for (const html of views) assert.doesNotMatch(html,/建议使用|可以继续用/)
  const auto = renderToStaticMarkup(createElement(CheckReport,{reports:[local],pageChecks:true,
    testInventory:{status:'complete',missingCount:0,samples:[]}}))
  assert.doesNotMatch(auto,/建议先试|建议使用/)
})
