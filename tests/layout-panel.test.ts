import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { layoutReport } from '../server/layout-analysis.ts'
import type { WebIteration } from '../shared/web-versions.ts'
import { loadComponent } from './render-component.ts'

const {VersionWorkspace,readWebVersions} = await loadComponent<typeof import('../web/web-versions.tsx')>('web/web-versions.tsx')
const clean = {headings: 1, controls: 4, textLength: 80, issues: []}
const result = layoutReport({desktop: {...clean, issues: [{kind: 'orphan', count: 1}]}},
  {desktop: {...clean, issues: [{kind: 'clipped', count: 1}]}})

function render(extras: Partial<WebIteration>, adopted: string | null = 'C',
  recommendation: {recommended?: string | null} = {recommended: 'C'}) {
  const item: WebIteration = {
    id: 'next', baseId: 'C', number: 1, request: '调整首屏标题', status: 'succeeded', model: null,
    reasoningEffort: null, error: null, path: 'example', startedAt: '2026-12-12T10:00:00Z', finishedAt: '2026-12-12T10:01:00Z',
    check: {slot: '优化 1', ok: true, trials: [], detail: '页面可用'}, ...extras,
  }
  return renderToStaticMarkup(createElement(VersionWorkspace, {
    taskId: 'task', competitionId: 'round', version: 'v1', originalPages: [],
    initial: {revision: 2, ...(adopted ? {adopted} : {proposed: 'C'}), iterations: [item]}, ...recommendation,
    disabled: false, onBusy() {}, renderAdvice: () => recommendation.recommended ? '入口醒目，<script>提醒</script>' : null,
    renderOriginals: () => null, renderPair: () => null,
  }))
}

test('预览优化版仍以已采纳的方案为编辑起点，空草稿或执行中不能发起下一次生成', () => {
  const html = render({})
  assert.match(html, /已采纳方案 C.*你想改什么？.*基于方案 C.*使用一次账号配额/)
  assert.match(html, /导出成品.*<details class="edit-disclosure"><summary>.*继续修改.*<\/summary>.*你想改什么？/)
  assert.match(html, /<button[^>]*disabled=""[^>]*>确认生成优化版/)
  assert.match(html, /试用网页.*优化 1 · 基于方案 C.*返回修改.*请先采纳这一版/)
  assert.match(html, /<\/details>.*当前修改基于方案 C.*导出.*请先采纳这一版.*正在读取优化前后的页面/)
  const plan = html.match(/<details class="version-plan">[\s\S]*?<\/details>/)?.[0]
  assert.ok(plan)
  assert.doesNotMatch(plan, /当前修改基于方案 C/)
  assert.equal(html.split('查看这次的修改要求').length - 1, 1)
  const running = render({status: 'running', check: undefined})
  assert.match(running, /停止优化/)
  assert.doesNotMatch(running, /确认生成优化版|返回修改|查看这次的修改要求/)
})

test('优化进度或提交后核对卡住时 15 秒退出，可以只重读版本，迟到响应不覆盖选择', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const path = '/tasks/example/preview/versions'
  const stalled = Promise.withResolvers<Response>()
  const requests:RequestInit[] = []
  const request = t.mock.method(globalThis, 'fetch', (url:string, init:RequestInit) => {
    assert.equal(url,'/api' + path)
    requests.push(init)
    return stalled.promise
  })
  const controller = new AbortController()
  const first = readWebVersions(path,controller.signal)
  t.mock.timers.tick(14_999)
  assert.equal(requests[0].signal?.aborted,false)
  t.mock.timers.tick(1)
  assert.equal(requests[0].signal?.aborted,true)
  await assert.rejects(first,/超时/)
  assert.equal(controller.signal.aborted,false)
  const next = {revision:4,adopted:'C',iterations:[]}
  request.mock.mockImplementation(async (_url:string,init:RequestInit) => {
    requests.push(init)
    return Response.json({versions:next})
  })
  const result = await readWebVersions(path,controller.signal)
  stalled.resolve(Response.json({versions:{revision:3,adopted:'B',iterations:[]}}))
  await Promise.resolve()
  assert.deepEqual(result,next)
  assert.equal(requests.length,2)
  assert.ok(requests.every(init=>(init.method??'GET')==='GET' && !init.body))
})

test('离开网页版本后取消在途读取，失效的采纳记录不能恢复导出',async t => {
  const controller = new AbortController()
  const path = '/tasks/example/preview/versions'
  const request = t.mock.method(globalThis,'fetch',(_url:string,_init:RequestInit)=>new Promise<Response>(()=>{}))
  const reading = readWebVersions(path,controller.signal)
  controller.abort()
  assert.equal(request.mock.calls[0].arguments[1]?.signal?.aborted,true)
  await assert.rejects(reading,{name:'AbortError'})
  await assert.rejects(readWebVersions(path,controller.signal),{name:'AbortError'})
  assert.equal(request.mock.callCount(),1)
  for (const versions of [null,{revision:1,adopted:'missing',iterations:[]},{revision:0,adopted:'A',iterations:[]}]) {
    request.mock.mockImplementation(async()=> Response.json({versions}))
    await assert.rejects(readWebVersions(path,new AbortController().signal),/核对/)
  }
  const previous = {revision:3,adopted:'C',iterations:[]}
  for (const versions of [{...previous,revision:2},{...previous,adopted:'A'}]) {
    request.mock.mockImplementation(async()=>Response.json({versions}))
    await assert.rejects(readWebVersions(path,new AbortController().signal,previous),/核对/)
  }
  const stale = render({check:undefined},'next')
  assert.match(stale,/采纳版本待核对.*重新读取状态/)
  assert.doesNotMatch(stale,/导出成品/)
})

test('刷新后仍显示首屏复查证据，历史报告不能直接重复调用模型', () => {
  const html = render({layout: result})
  assert.ok(html.includes(result.summary))
  assert.ok(html.includes(result.reasons[0]))
  assert.match(html, /重新检查排版/)
  assert.match(html, /class="secondary">采纳优化 1/)
  assert.doesNotMatch(html, /确认自动优化一次/)
  assert.ok(!render({layout: result}, 'A').includes(result.summary))
})

test('完整协作把建议与人工采纳分开，优化有效时优先展示新版', () => {
  const better = render({layout: layoutReport(result.before, {desktop: clean})}, null)
  assert.match(better, /建议先看优化 1/)
  assert.match(better, /建议先看优化 1.*去选版本.*优化版本对比.*选定网页版本.*采纳优化 1/)
  assert.match(better, /尚未采纳/)
  assert.match(better, /class="primary">采纳优化 1/)
  assert.match(better, /查看原始三版/)
  assert.match(better, /<details[^>]*><summary>查看检查依据.*重新检查排版.*只在本机检查，不调用模型/)
  assert.ok(better.indexOf('采纳优化 1') < better.indexOf('采纳方案 C'))
  assert.doesNotMatch(better, /已采纳方案|确认生成优化版/)
  const keep = render({layout: result}, null)
  assert.match(keep, /建议先看方案 C/)
  assert.match(keep, /class="primary">采纳方案 C/)
  const failed = render({status: 'failed', error: '生成中断'}, null)
  assert.match(failed, /生成中断/)
  assert.doesNotMatch(failed, /采纳优化 1/)
})

test('旧版和复查异常时都能单独检查排版，失败不显示推荐采纳', () => {
  const html = render({layoutError: '首屏复查未完成'})
  assert.match(html, /首屏复查未完成/)
  assert.match(html, /class="secondary">采纳优化 1/)
  assert.match(render({}), />检查排版</)
  assert.doesNotMatch(html, /建议采用新版/)
})

test('优化对比先交代推荐依据和采纳范围，检查记录默认折叠', () => {
  const layout = layoutReport(result.before, {desktop: clean})
  const html = render({layout}, null, {recommended: 'C'})
  assert.match(html, /建议先看优化 1.*优化 1.*方案 C.*电脑首屏的标题末行不再只有一个字/)
  assert.match(html, /AI 在原始三版中推荐了方案 C.*本机排版复查/)
  assert.match(html, /采纳优化 1.*<details class="version-advice"><summary>AI 推荐方案 C 的理由.*入口醒目，&lt;script&gt;提醒/)
  assert.match(html, /尚未采纳.*只在本任务保存选择，不合并到原项目/)
  assert.match(html, /<details class="proposal-evidence"><summary>查看检查依据/)
  assert.doesNotMatch(html, /<script>|已采纳方案|确认自动优化一次/)
})

test('缺失、无胜出者或已改变的推荐不会用于突出旧版或优化版', () => {
  const layout = layoutReport(result.before, {desktop: clean})
  for (const recommended of [null, undefined, 'B']) {
    const html = render({layout}, null, {recommended})
    assert.doesNotMatch(html, /建议先看|AI 推荐方案 C|class="primary">采纳(优化 1|方案 C)/)
    assert.match(html, /采纳方案 C.*采纳优化 1.*查看原始三版/)
    if (recommended) assert.match(html, /AI 推荐方案 B.*入口醒目/)
    else assert.doesNotMatch(html, /AI 推荐方案|入口醒目/)
  }
})

test('排版未完成或结论不明确时不误报新版改善，保留警告和重新检查入口', () => {
  const unfinished = render({layoutError: '测量中断'}, null)
  assert.match(unfinished, /排版.*测量中断.*重新检查排版/)
  assert.doesNotMatch(unfinished, /建议先看优化|class="primary">采纳优化/)
  const uncertain = render({layout: layoutReport(result.before, result.before)}, null)
  assert.match(uncertain, /暂时无法推荐新版/)
  assert.doesNotMatch(uncertain, /建议先看优化|class="primary">采纳优化/)
})
