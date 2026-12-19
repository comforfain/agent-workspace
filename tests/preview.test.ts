import assert from 'node:assert/strict'
import test from 'node:test'
import { Children, createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition } from '../server/competition-store.ts'
import type { AgentInfo } from '../shared/agents.ts'
import type { AutomaticCheck } from '../shared/automatic.ts'
import type { PairRun } from '../shared/pair.ts'
import { checkVersion, type LocalReport } from '../shared/local-checks.ts'
import type { StaticPage } from '../web/preview-document.ts'
import type { WebIteration } from '../shared/web-versions.ts'
import { inspectionVersion, previewPath, previewVersion, type PreviewSource, type PreviewResponse } from '../shared/preview.ts'
import { frameDocument } from '../web/preview-document.ts'
import { checkPatches } from '../web/trial-session.ts'
import { projectTrialClient } from '../web/project-trial-client.ts'
import type { ProjectTrialState, ProjectTrialTarget } from '../shared/project-trial.ts'
import { draftKey } from '../web/iteration-draft.ts'
import { previewName, previewSelection } from '../web/preview-stage.ts'
import { loadComponent } from './render-component.ts'

const { AgentContext, CandidateResult, LoadedPreview, WebPreview, PreviewBoard, PreviewRefresh, PreviewFrame, PairPanel, PairPreviewContent, PickDialog, RecoveryPrompt, hasWebChanges, matchesPreview } =
  await loadComponent<typeof import('./preview-components.ts')>('tests/preview-components.ts')
const sources = ['A', 'B'].map((slot): PreviewSource => ({slot, candidateId: 'c' + slot, executionId: 'e' + slot,
  snapshotHash: 'hash' + slot, entry: 'index.html', html: '<h1>Hello</h1>', styles: {}, images: {}}))

test('刷新前列出会丢失的内容，取消不发请求，提示范围变化后必须重新确认', () => {
  let calls = 0, pending = '', loss = '未保存的修改要求'
  const panel = () => PreviewRefresh({refresh:() => { calls++ }, loss, pending, ask:value => { pending = value }})
  function click(name:string) {
    let hits = 0
    function visit(nodes:ReactNode) {
      Children.forEach(nodes, child => {
        if (!isValidElement<{children:ReactNode; 'aria-label'?:string; onClick:()=>void}>(child)) return
        if (child.type === 'button' && (child.props['aria-label'] ?? child.props.children) === name) {
          hits++
          child.props.onClick()
        } else if (child.type === 'div') visit(child.props.children)
      })
    }
    visit(panel().props.children)
    assert.equal(hits,1)
  }
  click('重新读取')
  assert.match(renderToStaticMarkup(panel()),/会丢弃未保存的修改要求.*取消.*放弃并重新读取/)
  click('取消')
  assert.doesNotMatch(renderToStaticMarkup(panel()),/放弃并重新读取/)
  click('重新读取')
  loss = '未保存的修改要求和本次验收结果'
  assert.doesNotMatch(renderToStaticMarkup(panel()),/放弃并重新读取/)
  click('重新读取')
  assert.match(renderToStaticMarkup(panel()),/会丢弃未保存的修改要求和本次验收结果/)
  assert.equal(calls,0)
  click('放弃并重新读取')
  assert.equal(calls,1)
  loss = ''
  click('重新读取')
  assert.equal(calls,2)
})

test('预览只为可用版本提供反馈入口，试出问题后隐藏这版的推荐，外观偏好仍独立', () => {
  const page = {srcDoc: frameDocument('<div>网页</div>'), limited: false}
  const views = ['A','B'].map(slot=>({slot,name:'测试',page}))
  const open = () => assert.fail('初始展示不应记录或选择版本')
  const feedback = {slots:['A','B'],issues:['B'],open}
  const board = renderToStaticMarkup(createElement(PreviewBoard,{views,storageKey:'test',preferred:'B',feedback}))
  assert.match(board,/更喜欢 A.*记录 A 的试用结果.*更喜欢 B.*查看 B 的问题/)
  assert.match(board,/切换试用版本.*aria-pressed="false">方案 B/)
  assert.doesNotMatch(board,/AI 建议先看/)
  const partial = renderToStaticMarkup(createElement(PreviewBoard,{
    views:[{...views[0],partial:true},views[1]],feedback:{...feedback,slots:['A']},
  }))
  assert.doesNotMatch(partial,/记录 A 的试用结果|查看 B 的问题/)
})

test('窄窗口找回试用问题后，不默认打开出问题的版本，也不替另一版加推荐', () => {
  const page = {srcDoc:frameDocument('预览'),limited:false}
  const views = ['A','B'].map(slot=>({slot,name:'示例',page}))
  const render = (issues:string[], options:Partial<Parameters<typeof PreviewBoard>[0]> = {}) =>
    renderToStaticMarkup(createElement(PreviewBoard,{views,feedback:{slots:['A','B'],issues},...options}))
  for (const html of [render(['A']),render(['A'],{preferred:'A'}),render(['A','B'],{recommended:'B'})]) {
    assert.match(html,/aria-pressed="true">全部并排/)
    assert.doesNotMatch(html,/AI 建议先看|AI 推荐|preview-recommended|data-inactive/)
  }
  assert.match(render(['A'],{preferred:'B'}),/aria-pressed="true">方案 B<small>AI 建议先看/)
  assert.match(render(['B'],{adopted:'B'}),/aria-pressed="true">方案 B<small>已采纳/)
  assert.match(render(['B'],{initialSlot:'B'}),/aria-pressed="true">方案 B/)
})

test('本机检查待核对时暂停对应的推荐，仍能手动查看和记录试用结果', () => {
  const views = ['A','B'].map(slot => ({slot,name:'示例',page:{srcDoc:frameDocument(slot),limited:false}}))
  const render = (cautions:string[],selected?:string) => renderToStaticMarkup(createElement(PreviewBoard,{
    views, preferred:'A',feedback:{slots:['A','B'],issues:[],cautions,selected,open:() => assert.fail()},
  }))
  for (const html of [render(['A']),render(['A','B'])]) {
    assert.match(html,/aria-pressed="true">全部并排/)
    assert.match(html,/记录 A 的试用结果.*记录 B 的试用结果/)
    assert.doesNotMatch(html,/AI 建议先看|AI 推荐|查看 . 的问题|已采用|data-inactive/)
  }
  assert.match(render(['B']),/aria-pressed="true">方案 A<small>AI 建议先看/)
  assert.match(render(['A'],'A'),/aria-pressed="true">方案 A<\/button>/)
})

test('在结果区选 B 时窄窗口优先显示 B，保留两份试用页面并且不替用户采用', () => {
  const views = ['A','B'].map(slot => ({slot,name:'示例',page:{srcDoc:frameDocument(slot),limited:false}}))
  const feedback = {slots:['A','B'],issues:['B'],selected:'B'}
  const html = renderToStaticMarkup(createElement(PreviewBoard,{views,feedback,preferred:'A',storageKey:'test'}))
  assert.match(html,/id="result-preview"/)
  assert.match(html,/aria-pressed="false">方案 A.*aria-pressed="true">方案 B.*全部并排/)
  assert.match(html,/data-slot="A"[^>]*data-inactive="true"/)
  assert.doesNotMatch(html,/data-slot="B"[^>]*data-inactive|已采用|已采纳|preview-adopted/)
  assert.equal(html.match(/<iframe /g)?.length,2)
  assert.match(html,/更喜欢 B/)
  const stale = renderToStaticMarkup(createElement(PreviewBoard,{views,feedback:{...feedback,slots:['A']}}))
  assert.match(stale,/aria-pressed="true">方案 A/)
})

test('采用记录只标记核对过的方案，撤销、中断或版本不符不沿用旧标记、外观偏好和检查入口', () => {
  const views = ['A','B'].map(slot => ({slot,name:'示例',page:{srcDoc:frameDocument(slot),limited:false}}))
  function render(history:'merged'|'rolled_back'|'interrupted',slots=['A','B'],applied='B') {
    const feedback = {slots,issues:[],cautions:['B'],history,applied,selected:'A',open:() => assert.fail()}
    return renderToStaticMarkup(createElement(PreviewBoard,{views,feedback,storageKey:'test',reviewable:true,
      preferred:'A',recommended:'A'}))
  }
  const applied = render('merged')
  assert.match(applied,/aria-pressed="false">方案 A.*aria-pressed="true">方案 B<small>已采用/)
  assert.match(applied,/data-slot="B"[^>]*class="preview-card preview-adopted".*已采用/)
  assert.match(applied,/当时的方案副本.*原项目/)
  assert.match(applied,/看检查结果/)
  assert.equal(applied.match(/<iframe /g)?.length,2)
  assert.doesNotMatch(applied,/更喜欢|记录 . 的试用结果|AI 推荐|AI 建议先看|已采纳/)
  const rolled = render('rolled_back')
  assert.match(rolled,/已撤销.*当前方案副本.*可能与当时采用的版本不同/)
  assert.doesNotMatch(rolled,/撤销前的方案副本/)
  const interrupted = render('interrupted')
  assert.match(interrupted,/原项目.*核对/)
  for (const html of [rolled,interrupted,render('merged',['A']),render('merged',['A','B'],'C')]) {
    assert.doesNotMatch(html,/已采用|已采纳|preview-adopted|更喜欢|试用结果|AI 推荐|AI 建议先看|看检查结果/)
    assert.match(html,/aria-pressed="true">全部并排/)
  }
})

test('修复前的页面加载中或读取失败仍能看当前版，重试仅针对修复前的页面', () => {
  const current = {slot:'当前版本',name:'测试',page:{srcDoc:frameDocument('当前页面'),limited:false}}
  const before = {slot:'修复前', name:'测试'}
  const loading = renderToStaticMarkup(createElement(PreviewBoard,{comparing:'A',views:[{...before,busy:true},current]}))
  assert.match(loading,/修复前.*正在载入页面.*当前版本.*<iframe /)
  assert.doesNotMatch(loading,/重新读取修复前的页面/)
  const failed = {...before,error:'读取对比超时。',retry:() => assert.fail()}
  const html = renderToStaticMarkup(createElement(PreviewBoard,{comparing:'A',views:[failed,current]}))
  assert.match(html,/读取对比超时.*<button[^>]+>重新读取修复前的页面.*当前版本.*<iframe /)
  assert.doesNotMatch(html,/aria-label="重新读取"|放弃并重新读取/)
})

test('对比按任务、修复执行和优化前后版本核对，两次优化不能复用上次的页面', async () => {
  const {repairComparison,iterationComparison} = await loadComponent<typeof import('../web/preview-comparison.ts')>('web/preview-comparison.ts')
  const original = repairComparison('task/a','cA','A','eA')
  assert.equal(original.path,'/tasks/task%2Fa/preview/original/cA')
  assert.deepEqual(original.verify({item:sources[0]}),[sources[0]])
  for (const change of [{candidateId:'cB'},{slot:'B'},{executionId:'eB'}]) {
    assert.throws(()=>original.verify({item:{...sources[0],...change}}),/核对/)
  }
  const base = {...sources[0],componentId:'base'}
  const improved = {...base,candidateId:'first',executionId:'first',slot:'优化 1',componentId:'one'}
  const latest = {...improved,candidateId:'second',executionId:'second',slot:'优化 2',componentId:'two'}
  const first = iterationComparison('/tasks/t/preview/versions','first','A',1,sources)
  const second = iterationComparison('/tasks/t/preview/versions','second','first',2,sources)
  assert.equal(second.path,'/tasks/t/preview/versions/compare/second')
  assert.deepEqual(first.verify({items:[base,improved]}),[base,improved])
  assert.deepEqual(second.verify({items:[improved,latest]}),[improved,latest])
  for (const change of [{slot:'B'},{snapshotHash:'older'},{candidateId:'other'},{executionId:'different'}]) {
    assert.throws(()=>first.verify({items:[{...base,...change},improved]}),/核对/)
  }
  for (const items of [[base,improved],[base,latest],[latest,improved],[improved,{...latest,componentId:'one'}],[]]) {
    assert.throws(()=>second.verify({items}),/核对/)
  }
})

test('本地资源定位只允许同级或子目录，不接受系统路径、外部地址及越界引用', () => {
  assert.equal(previewPath('ui/index.html', './assets/%E5%9B%BE.png?v=1#icon'), 'ui/assets/图.png')
  for (const url of ['//host/icon.png', 'https://host/x', '/file', '../img.png', '.hidden/x.css',
    '%2e%2e/demo', 'foo%5Cbar', 'C:/dir', 'a/CON.css', 'x%00.png', '#fragment', 'data:image/png,1']) {
    assert.equal(previewPath('ui/index.html', url), undefined, url)
  }
})

test('无脚本沙箱使用内嵌文档，内容不进入工作台 DOM，缺页时保留可预览的一侧', () => {
  const page = {srcDoc: frameDocument('<h1>页面</h1>'), limited: false}
  const html = renderToStaticMarkup(createElement(PreviewFrame, {slot: 'A', page}))
  assert.match(html, /sandbox=""/)
  assert.match(html, /referrerPolicy="no-referrer"/i)
  assert.match(html, /width="1100"/)
  assert.doesNotMatch(html, /<h1>|allow-scripts|allow-same-origin| src="/)
  assert.ok(page.srcDoc.indexOf('Content-Security-Policy') < page.srcDoc.indexOf('<h1>'))
  assert.match(page.srcDoc, /default-src 'none'.*base-uri 'none'.*form-action 'none'/)
  const board = renderToStaticMarkup(createElement(PreviewBoard, {views: [
    {slot: 'A', name: '版本一', page}, {slot: 'B', name: '版本二', error: '没有入口'},
  ]}))
  assert.equal(board.match(/<iframe/g)?.length, 1)
  assert.match(board, /放大方案 A.*没有入口/)
  assert.doesNotMatch(board, /更喜欢|确认合并|AI 推荐/)
})

test('试用入口仅供完整网页，脚本数据不会拼入页面，试用框仍拒绝脚本和表单授权', () => {
  const page = {srcDoc: frameDocument('<div>安全布局</div>'), limited: true,
    trial: {script: 'throw Error("不应写入页面")', jobsDemo: true, omittedFiles: []}}
  const render = (partial: boolean) => renderToStaticMarkup(createElement(PreviewBoard,
    {views: [{slot: 'B', name: '版本二', page, partial}]}))
  assert.match(render(false), /试试筛选/)
  assert.doesNotMatch(render(false), /运行看看/)
  assert.doesNotMatch(render(true), /试试筛选/)
  assert.doesNotMatch(render(false), /不应写入页面|allow-scripts|allow-forms|allow-same-origin/)
  const frame = renderToStaticMarkup(createElement(PreviewFrame, {slot: 'B', page, trial: () => undefined}))
  assert.match(frame, /交互页面.*sandbox="allow-same-origin"/)
  assert.doesNotMatch(frame, /不应写入页面|allow-scripts|allow-forms|allow-popups/)
  const projectTrial = {mode:'competition' as const, taskId:'task-id', candidateId:'candidate-id',
    executionId:'execution-id', snapshotHash:'snapshot-hash'}
  const supported = (partial: boolean) => renderToStaticMarkup(createElement(PreviewBoard,
    {views: [{slot: 'B', name: '版本二', page: {...page, projectTrial}, partial}]}))
  assert.match(supported(false), /试试筛选<\/button>.*运行看看<\/button>/)
  assert.match(supported(false), /6 条示例任务.*运行看看.*确认后.*模拟数据运行项目副本.*不改原文件/)
  assert.doesNotMatch(supported(false), /snapshot-hash|candidate-id|confirmTrial|确认并运行/)
  assert.doesNotMatch(supported(true), /运行看看|试试筛选/)
})

const target: ProjectTrialTarget = {mode:'pair', taskId:'t', candidateId:'a', executionId:'e', snapshotHash:'s'}

test('双人协作先提供修改结果预览，再看验收，未完成、已删除或纯代码改动不展示空预览', () => {
  const binding = {agentId:'codex', model:null, reasoningEffort:null}
  const pair: PairRun = {id:'a', taskId:'t', stage:'passed', writer:binding, reviewer:binding,
    startedAt:'2026-12-09T00:00:00Z', finishedAt:'2026-12-09T00:00:01Z',
    rounds:[{summary:'改了任务清单', snapshotHash:'s', files:[{status:'modified', path:'index.html', patch:''}],
      review:{summary:'未发现问题', verdict:'pass', findings:[]}}]}
  const unused = () => assert.fail('展示时不得开始任务或发送请求')
  const render = () => renderToStaticMarkup(createElement(PairPanel, {projectId:'p', taskId:'t', pair, disabled:false,
    workspace:'', openTask:unused, refresh:unused}))
  assert.match(render(), /预览修改结果.*不改原项目.*id="result-review"/)
  assert.doesNotMatch(render(), /<iframe|href="#result-review"/)
  pair.stage = 'reviewing'
  assert.doesNotMatch(render(), /预览修改结果/)
  pair.stage = 'passed'
  pair.rounds[0].files = [{status:'deleted', path:'index.html', patch:''}, {status:'modified', path:'main.py', patch:''}]
  assert.doesNotMatch(render(), /预览修改结果/)
})

test('双人协作预览按实际能力区分静态外观、普通试用、示例筛选和真实副本入口，出错可以重试', () => {
  const render = (page?: StaticPage, error = '', loading = false, reviewable = true) =>
    renderToStaticMarkup(createElement(PairPreviewContent,
      {page, error, loading, reviewable, busy:false, toggle:() => assert.fail()}))
  const page = {srcDoc:frameDocument('<h1>清单</h1>'), limited:false}
  for (const history of ['merged','rolled_back','interrupted'] as const) {
    const html = renderToStaticMarkup(createElement(PairPreviewContent,
      {page,history,error:'',loading:false,reviewable:true,busy:false,toggle:() => assert.fail()}))
    assert.match(html,/这里预览的是任务副本/)
    assert.equal(html.includes('看检查结果'),history === 'merged')
  }
  const trial = {script:'private-script', jobsDemo:false, omittedFiles:[]}
  assert.match(render(page), /aria-expanded="true".*收起预览.*只能看布局.*href="#result-review".*看检查结果.*sandbox=""/)
  assert.doesNotMatch(render(page, '', false, false), /试用网页|试试筛选|运行看看|看检查结果/)
  const ordinary = render({...page, trial})
  assert.match(ordinary, /试用网页.*按钮和输入框.*试用网页<\/button>/)
  assert.doesNotMatch(ordinary, /只能看布局|试试筛选|运行看看|private-script/)
  const jobs = {...page, trial:{...trial, jobsDemo:true}}
  assert.match(render(jobs), /6 条示例任务.*试试筛选<\/button>/)
  assert.doesNotMatch(render(jobs), /运行看看/)
  assert.match(render({...jobs, projectTrial:target}), /确认后.*模拟数据.*试试筛选<\/button>.*运行看看<\/button>/)
  assert.match(render(undefined, '', true), /disabled="".*正在核对文件.*aria-busy="true"/)
  assert.match(render(undefined, '没有入口'), /重新预览.*role="alert">没有入口/)
})

test('同屏试用与偏好不代表选版，只有可处理的项目显示看检查结果', () => {
  const views = sources.map(item => ({slot:item.slot, name:'示例', page:{srcDoc:frameDocument('清单'), limited:false}}))
  const html = renderToStaticMarkup(createElement(PreviewBoard, {views, reviewable:true, storageKey:'demo'}))
  assert.match(html, /href="#result-review".*看检查结果.*更喜欢 A.*更喜欢 B.*试用和偏好都不会修改原项目/)
  assert.doesNotMatch(html, /已采纳|确认修改原项目/)
  assert.doesNotMatch(renderToStaticMarkup(createElement(PreviewBoard, {views, demo:true})), /看检查结果/)
})

const session: ProjectTrialState = {id:'active', status:'starting', expiresAt: Date.now() + 300000, jobs:[]}
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test('项目运行仅显式确认后启动，收到迟到的 ID 时仍会停止，切换任务后不写回界面', async () => {
  for (const unmount of [false, true]) {
    const calls: string[] = []
    const messages: string[] = []
    const start = Promise.withResolvers<ProjectTrialState>()
    const client = projectTrialClient(target, view => messages.push(view.phase), () => messages.push('closed'),
      async (path, data, _signal, keepalive) => {
        calls.push(path)
        if (calls.length === 1) {
          assert.deepEqual(data, {...target, confirmTrial:true})
          return start.promise
        }
        assert.equal(keepalive, true)
        return {...session, status:'stopped'}
      })
    assert.equal(calls.length, 0)
    client.start()
    client.start()
    if (unmount) client.dispose()
    else client.close()
    start.resolve(session)
    await tick()
    client.dispose()
    assert.deepEqual(calls, ['/tasks/t/project-trial','/project-trial/active/stop'])
    assert.deepEqual(messages, unmount ? ['starting'] : ['starting','stopping','stopped','closed'])
  }
})

test('停止请求优先于迟到的再次演示，达到三次时不能再运行，失败不伪装成已停止', async () => {
  for (const count of [1, 3]) {
    const calls: string[] = []
    const messages: string[] = []
    const demo = Promise.withResolvers<ProjectTrialState>()
    const ready: ProjectTrialState = {...session, status:'ready', jobs:Array(count).fill({id:'j'})}
    const client = projectTrialClient(target, view => messages.push(view.phase), () => messages.push('closed'),
      async path => {
        calls.push(path)
        if (path.endsWith('/demo')) return demo.promise
        if (path.endsWith('/stop')) throw Error('连接断开')
        return ready
      })
    client.start()
    await tick()
    client.demo()
    client.demo()
    client.close()
    demo.resolve(ready)
    await tick()
    assert.equal(calls.filter(path => path.endsWith('/demo')).length, count === 3 ? 0 : 1)
    assert.equal(messages.at(-1), 'unconfirmed')
    assert.ok(!messages.includes('closed'))
    client.dispose()
  }
})

test('项目启动后查询状态，关闭请求等服务确认停止后再关窗', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const stopped = Promise.withResolvers<ProjectTrialState>()
  const seen: string[] = []
  const client = projectTrialClient(target, view => seen.push(view.phase), () => seen.push('closed'),
    async (path, data) => {
      if (path.endsWith('/stop')) return stopped.promise
      if (path.endsWith('/active') && data === undefined) {
        return {...session, status:'ready', jobs:[{id:'j', status:'success', kind:'demo', created_at:'', message:''}]}
      }
      return session
    })
  client.start()
  await tick()
  t.mock.timers.tick(800)
  await tick()
  assert.equal(seen.at(-1), 'ready')
  client.close()
  client.start()
  assert.equal(seen.at(-1), 'stopping')
  stopped.resolve({...session, status:'stopped'})
  await tick()
  assert.deepEqual(seen.slice(-2), ['stopped', 'closed'])
  client.dispose()
})

test('隔离引擎仅能修改已核对的节点，拒绝活动标签、异常属性和过深或过多的子树', () => {
  const ids = new Set(['list'])
  const node = {tag: 'span', text: '<b>作为文字</b>', className: '', children: []}
  assert.ok(checkPatches([{id: 'list', children: [node]}], ids))
  assert.ok(!checkPatches([{id: 'secret', text: ''}], ids))
  for (const tag of ['img','style','iframe','input','script','svg','a']) {
    assert.ok(!checkPatches([{id:'list', children:[{...node, tag}]}], ids))
  }
  assert.ok(!checkPatches([{id: 'list', disabled: 1}], ids))
  assert.ok(!checkPatches([{id: 'list', children: Array(257).fill(node)}], ids))
  let deep: unknown = node
  for (let i = 0; i < 8; i++) deep = {...node, children:[deep]}
  assert.ok(!checkPatches([{id:'list', children:[deep]}], ids))
})

test('点选副本固定为电脑尺寸，禁用脚本、表单和外部资源', () => {
  const page = {srcDoc: frameDocument('<button>添加</button>'), limited: false}
  const html = renderToStaticMarkup(createElement(PickDialog, {
    name: '方案 C', choose: () => assert.fail(), cancel: () => assert.fail(),
    children: ({name, picker}) => createElement(PreviewFrame, {slot: name, picker, page}),
  }))
  assert.match(html, /点选区域 · 方案 C.*sandbox="allow-same-origin".*width="1100".*height="720"/)
  assert.match(html, /取消点选/)
  assert.doesNotMatch(html, /预览尺寸|手机|preview-devices|allow-scripts|allow-forms|<button>| src="/)
  assert.match(page.srcDoc, /default-src 'none'.*form-action 'none'/)
})

test('试用默认优先展示已采纳版、排版建议或推荐版，不替用户做采纳决定', () => {
  const views = ['C', '优化 1'].map(slot => ({slot, name: '示例', page: {srcDoc: frameDocument('测试'), limited: false}}))
  const render = (adopted?: string, preferred?: string) => renderToStaticMarkup(createElement(PreviewBoard, {
    views, improving: true, adopted, preferred,
  }))
  const proposed = render(undefined, '优化 1')
  assert.match(proposed, /title="方案 C 的静态页面".*title="优化 1 的静态页面"/)
  assert.doesNotMatch(proposed, /方案 优化/)
  assert.match(proposed, /切换试用版本.*aria-pressed="false">方案 C.*aria-pressed="true">优化 1.*建议先看.*全部/)
  assert.equal(proposed.match(/<iframe/g)?.length, 2)
  assert.equal(proposed.match(/data-inactive="true"/g)?.length, 1)
  assert.doesNotMatch(proposed, /已采纳|AI 推荐|更喜欢/)
  assert.match(render('C', '优化 1'), /切换试用版本.*aria-pressed="true">方案 C.*已采纳.*aria-pressed="false">优化 1/)
  const after = renderToStaticMarkup(createElement(PreviewBoard, {views, improving: true, adopted: 'C', initialSlot: '优化 1'}))
  assert.match(after, /切换试用版本.*aria-pressed="false">方案 C.*已采纳.*aria-pressed="true">优化 1<\/button>/)
  assert.doesNotMatch(after, /建议先看|AI 推荐/)
  assert.doesNotMatch(render(undefined, '过期的版本'), /建议先看|已采纳/)
  const pair = sources.map((item, i) => ({...views[i], slot: item.slot}))
  const original = renderToStaticMarkup(createElement(PreviewBoard, {views: pair, recommended: 'B'}))
  assert.match(original, /切换试用版本.*aria-pressed="true">方案 B.*推荐/)
  assert.doesNotMatch(original + proposed, /AI 建议先看/)
  const code = renderToStaticMarkup(createElement(PreviewBoard, {views: pair, preferred: 'B'}))
  assert.match(code, /切换试用版本.*aria-pressed="true">方案 B<small>AI 建议先看/)
  assert.match(code, /放大方案 A.*data-slot="B".*AI 建议先看.*放大方案 B/)
  assert.equal(code.match(/AI 建议先看/g)?.length, 2)
  assert.doesNotMatch(code, /已采纳/)
  const partial = renderToStaticMarkup(createElement(PreviewBoard, {views: [views[0], {...views[1], partial: true}]}))
  assert.doesNotMatch(partial, /切换试用版本|data-inactive/)
  assert.match(partial, /部分结果/)
})

test('宽屏默认并排，窄屏优先推荐，手动切换优先且不会选中已不存在的版本', () => {
  const pair = ['C', '优化 1']
  const trio = ['A', 'B', 'C']
  assert.equal(previewSelection(pair, 320, undefined, ['优化 1']), '优化 1')
  assert.equal(previewSelection(pair, 600, undefined, ['优化 1']), '')
  assert.equal(previewSelection(trio, 800, undefined, [undefined, 'B']), 'B')
  assert.equal(previewSelection(trio, 1024, undefined, ['B']), '')
  assert.equal(previewSelection(trio, 1024, 'A', ['B']), 'A')
  assert.equal(previewSelection(trio, 320, '', ['C']), '')
  assert.equal(previewSelection(pair, 390, 'A', [null, 'B', 'C']), 'C')
  assert.deepEqual(['A', 'B', 'C', '优化 1', '修复前'].map(previewName), ['方案 A', '方案 B', '融合 C', '优化 1', '修复前'])
})

test('专注对比和普通浏览共用每版唯一的隔离页面，未完成的版本仍展示错误', () => {
  const page = {srcDoc: frameDocument('<div>预览</div>'), limited: false}
  const views = ['A', 'B', 'C'].map(slot => ({slot, name: '示例', page}))
  const render = (failed: boolean) => renderToStaticMarkup(createElement(PreviewBoard, {
    views: failed ? [views[0], {slot: 'B', name: '示例', error: '加载失败'}] : views,
  }))
  const board = render(false)
  assert.match(board, /<dialog open="".*preview-stage.*专注对比.*切换试用版本.*全部并排.*data-mode="single"/)
  assert.equal(board.match(/<iframe /g)?.length, 3)
  assert.equal(board.match(/sandbox=""/g)?.length, 3)
  assert.doesNotMatch(board, /采纳方案|allow-scripts|allow-forms/)
  const partial = render(true)
  assert.match(partial, /data-mode="partial".*加载失败/)
  assert.doesNotMatch(partial, /专注对比|全部并排|data-inactive/)
})

test('按执行和快照绑定网页，旧轮次、换序、文件变化后不沿用建议', () => {
  const record = {id: 'round', candidates: sources.map(item => ({
    id: item.candidateId, slot: item.slot, executions: [{id: item.executionId, files: [{path: 'ui.css', status: 'modified'}]}],
  }))} as Competition
  const response = {competitionId: 'round', runId: null, items: sources}
  assert.equal(hasWebChanges(record), true)
  assert.ok(matchesPreview(record, response))
  assert.ok(!matchesPreview(record, {...response, items: [...sources].reverse()}))
  assert.ok(!matchesPreview(record, {...response, items: [{...sources[0], executionId: 'old'}, sources[1]]}))
  assert.ok(!matchesPreview(record, {...response, competitionId: 'old'}))
  assert.ok(!matchesPreview(record, {...response, runId: 'old'}))
  assert.ok(!matchesPreview(record, null))
  assert.ok(!matchesPreview(record, {...response,items:undefined} as unknown as PreviewResponse))
  assert.ok(!matchesPreview(record, {...response,items:[sources[0],null]} as unknown as PreviewResponse))
  assert.ok(previewVersion(sources))
  assert.notEqual(previewVersion(sources), previewVersion([{...sources[0], snapshotHash: 'changed'}, sources[1]]))
  assert.equal(previewVersion([{...sources[0], error: '过期'}, sources[1]]), undefined)
  assert.equal(inspectionVersion([{...sources[0], snapshotHash: undefined}, sources[1]]), undefined)
  assert.equal(inspectionVersion(sources), previewVersion(sources))
  for (const candidate of record.candidates) candidate.executions[0].files[0].path = 'task-count.mjs'
  assert.equal(hasWebChanges(record), false)
  record.candidates[0].executions.push({...record.candidates[0].executions[0], id: 'repair', files: []})
  assert.equal(hasWebChanges(record), true)
  assert.equal(hasWebChanges(record, true), false)
  record.candidates[0].executions[0].files[0].path = 'index.html'
  assert.equal(hasWebChanges(record, true), true)
})

const agent: AgentInfo = {
  id: 'test', name: '测试引擎', version: 'test', installed: true,
  defaultModel: {model: 'test-model', reasoningEffort: 'low'}, models: [],
  capabilities: {write: true, cancellation: true, readOnly: true, imageInput: true,
    resume: false, streaming: false, usage: false, interactiveApproval: false},
}

function preview(trio = false) {
  const items = (trio ? ['A', 'B', 'C'] : ['A', 'B']).map(slot => ({
    ...sources[0], slot, candidateId: 'c' + slot, executionId: 'e' + slot, snapshotHash: 'hash' + slot,
    html: '', componentId: 'component' + slot,
  }))
  const response: PreviewResponse = {competitionId: 'round', runId: null, items}
  const now = '2026-12-09T00:00:00Z'
  const timetable = {startedAt: now, finishedAt: now, model: null, reasoningEffort: null}
  const competition: Competition = {...timetable, id: 'round', taskId: 'task', status: 'succeeded',
    lanes: [], handoffRevision: null, candidates: items.map(item => ({
      id: item.candidateId, slot: item.slot, kind: item.slot === 'C' ? 'fusion' : 'implementation',
      branch: item.slot, path: item.slot, executions: [{...timetable, id: item.executionId, slot: item.slot,
        status: 'succeeded', nativeSessionId: null, usage: null, summary: '', error: null, commands: [], files: []}],
    }))}
  const version = previewVersion(items)!
  const checks: AutomaticCheck[] = items.map(item => ({slot: item.slot, ok: true, detail: '', trials: []}))
  if (trio) competition.fusion = {...competition.candidates[2].executions[0], kind: 'web', status: 'succeeded', slot: 'C', version, checks,
    path: 'C', branch: 'C', keepA: '布局', keepB: '交互', notes: '沿用标签样式',
    sourceHashes: {A: 'hashA', B: 'hashB'}, suiteHash: null, baseRunId: null}
  function render(closed = false, disabled = false, direct = false) {
    return renderToStaticMarkup(createElement(AgentContext.Provider, {value: {agents: [agent], defaultAgentId: agent.id}},
      createElement(LoadedPreview, {response, competition, closed, disabled, busy: false,
        tools:direct ? {openTask:() => assert.fail(), onBusy:() => assert.fail()} : undefined,
        onBusy: () => assert.fail(), refresh: () => assert.fail(), starting: false, startError: '', onStart: () => assert.fail()})))
  }
  return {response, competition, checks, version, render}
}

function failedReport(slot:string):LocalReport {
  return {slot,version:checkVersion,snapshotHash:'hash' + slot,checkedAt:'2026-12-09T00:00:00Z',
    checks:[{id:'syntax',label:'文件格式',status:'fail',detail:'格式有误',file:'index.html'}]}
}

test('只把网页检查发现的问题算给对应方案，未检查时不猜测，执行、快照或顺序错位时整组不归因',async()=>{
  const {previewCheckEvidence} = await loadComponent<typeof import('../web/preview.tsx')>('web/preview.tsx')
  const {competition,response,version,checks} = preview()
  const clear = {issueSlots:[],mismatch:false}
  const wrong = {issueSlots:[],mismatch:true}
  assert.deepEqual(previewCheckEvidence(competition,response),clear)
  assert.deepEqual(previewCheckEvidence(competition,response,{version,checks}),clear)
  const failed = {...checks[1],trials:[{kind:'button' as const,ordinal:1,outcome:'error' as const}]}
  const report = {version,checks:[checks[0],failed]}
  assert.deepEqual(previewCheckEvidence(competition,response,report),{issueSlots:['B'],mismatch:false})
  for (const a of [{...checks[0],unconfirmed:true},{...checks[0],ok:false}]) {
    assert.deepEqual(previewCheckEvidence(competition,response,{version,checks:[a,failed]}),{issueSlots:['A','B'],mismatch:false})
  }
  for (const items of [[],[failed],[failed,checks[0]],[failed,failed],[checks[0],failed,failed]]) {
    assert.deepEqual(previewCheckEvidence(competition,response,{version,checks:items}),wrong)
  }
  assert.deepEqual(previewCheckEvidence(competition,response,{...report,version:'old'}),wrong)
  assert.deepEqual(previewCheckEvidence(competition,{...response,competitionId:'other'},report),wrong)
  for(const change of [{snapshotHash:'new'},{executionId:'stale'},{candidateId:'other'},{slot:'A'}]) {
    const items = [response.items[0],{...response.items[1],...change}]
    assert.deepEqual(previewCheckEvidence(competition,{...response,items},report),wrong)
  }
})

test('手动两版先展示试用入口再给出决定，两版都打不开时只显示精简原因并保留处理区', () => {
  const {competition, response, render} = preview()
  for (const candidate of competition.candidates) {
    candidate.executions[0].files = [{status:'modified', path:'index.html', patch:''}]
  }
  assert.match(render(false, false, true), /看检查结果.*开始试用.*id="result-review"/)
  response.items = response.items.map(item => ({...item, error:'无法读取 ' + item.slot}))
  const html = render(false, false, true)
  assert.match(html, /暂时看不到网页预览.*重新读取.*查看原因.*无法读取 A.*无法读取 B.*id="result-review"/)
  assert.doesNotMatch(html, /<iframe|class="preview-card|只能看页面布局|开始试用|更喜欢|看检查结果/)
})

test('两版可直接预览时先显示验收区，可选的 AI 比较默认收起，已有本轮建议直接可见', t => {
  // 在离线组件测试里提供一段纯文本作为页面内容，只验证工作台的展示顺序和版本判断。
  const content = {childNodes:[{nodeType:3, textContent:'清单'}], querySelectorAll:() => []}
  const doc = {createElement:() => ({content})}
  for (const [key,value] of Object.entries({
    Node:{TEXT_NODE:3}, document:{implementation:{createHTMLDocument:() => doc}},
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{value,configurable:true})
    t.after(() => {
      if (original) Object.defineProperty(globalThis,key,original)
      else Reflect.deleteProperty(globalThis,key)
    })
  }
  const {response, competition, render} = preview()
  response.items = sources
  for (const candidate of competition.candidates) {
    candidate.executions[0].files = [{status:'modified', path:'index.html', patch:''}]
  }
  assert.match(render(false,false,true), /网页并排预览.*id="result-review".*preview-review-tools.*aria-expanded="false".*让 AI 帮我比较两版.*hidden=""[^]*想知道哪版代码更可靠/)
  response.reviews = {code:{choice:'B', reason:'检查空白输入', caution:'检查长标题', model:null, runId:previewVersion(sources)!}}
  assert.match(render(), /preview-review-tools.*aria-expanded="true".*查看 AI 的比较建议.*检查空白输入/)
  response.reviews.visual = {...response.reviews.code!,size:'desktop',reason:'界面清晰'}
  response.localReports = [failedReport('B')]
  const paused = render(false,false,true)
  assert.match(paused,/方案 B 的本机检查结果还要核对.*id="result-review".*preview-review-tools.*aria-expanded="false".*查看之前的 AI 评审.*hidden=""[^]*当时的视觉评审倾向方案 B.*界面清晰.*当时的代码评审倾向方案 B.*检查空白输入/)
  assert.doesNotMatch(paused,/AI 建议先看|更推荐方案 B|两次评审都推荐|你在试用时发现了问题/)
  response.reviews.visual = undefined
  response.reviews.code!.runId = 'old'
  assert.doesNotMatch(render(), /查看 AI 的比较建议|检查空白输入/)
  assert.doesNotMatch(render(true), /preview-review-tools/)
})

test('本机检查与自动评审相冲突时只保留回看入口，另一版或旧快照的问题不影响这版', () => {
  const {response, competition, checks, version, render} = preview()
  for (const candidate of competition.candidates) candidate.executions[0].files = [{status:'modified',path:'index.html',patch:''}]
  response.automatic = {checks,version,advice:{choice:'A',reason:'保留空白输入',caution:'试用表单',model:null,runId:version}}
  response.localReports = [failedReport('A')]
  const paused = render(false,false,true)
  assert.match(paused,/方案 A 的本机检查结果还要核对.*<details class="trio-checks"><summary>查看之前的评审和检查记录.*当时的代码评审倾向方案 A.*保留空白输入/)
  assert.doesNotMatch(paused,/AI 建议先看|AI 推荐方案|你在试用时发现了问题/)
  for (const other of [failedReport('B'),{...failedReport('A'),snapshotHash:'old'}]) {
    response.localReports = [other]
    assert.match(render(false,false,true),/AI 推荐方案 A.*AI 建议先看/)
  }
  response.localReports = []
  competition.candidates[0].executions[0].summary = '未通过：列表筛选。'
  const reported = render(false,false,true)
  assert.match(reported,/方案 A 的助手提到有检查没通过.*查看之前的评审和检查记录/)
  assert.doesNotMatch(reported,/本机检查结果还要核对|AI 建议先看|AI 推荐方案/)
})

test('等待预览期间能看到已经读到的失败记录和刷新入口，不能提前续跑', () => {
  const {competition} = preview()
  for (const actionsOnly of [false,true]) {
    const html = renderToStaticMarkup(createElement(WebPreview,{competition,actionsOnly,closed:false,disabled:false,
      busy:false,onBusy:()=>assert.fail(),starting:false,startError:'',onStart:()=>assert.fail(),
      unfinished:awaitingPreview => {
        assert.equal(awaitingPreview,!actionsOnly)
        return '方案 B 没做完'
      }}))
    assert.match(html,/方案 B 没做完.*正在.*刷新预览/)
    assert.match(html,actionsOnly ? /正在核对各版文件/ : /正在读取各方案的网页/)
    assert.doesNotMatch(html,/确认复查并继续|开始试用|通过验收|正在加载网页预览/)
  }
})

test('自动协作没有点评时，“两版都能显示”只说一次，试过的操作仍能展开', () => {
  const {response, checks, version, render} = preview()
  response.automatic = {checks,version}
  const html = render()
  assert.equal(html.match(/两版都能显示/g)?.length,1)
  assert.match(html,/试试哪版更顺手.*看看工作台试了哪些操作/)
})

test('自动比较先展示结论，抽查异常或执行中断时直接显示问题且不推荐', () => {
  const {response, competition, checks, version, render} = preview()
  response.automatic = {checks, version, advice: {
    choice: 'B', reason: '区分空白输入', caution: '留意边界', model: '比较模型', runId: version,
  }}
  const html = render()
  assert.match(html, /AI 推荐方案 B.*区分空白输入.*<details class="trio-checks".*两版都能显示.*网页并排预览.*把两版的优点融成方案 C/)
  assert.match(html, /data-slot="B".*AI 建议先看.*代码建议，未看画面/)
  assert.doesNotMatch(html, /已采纳/)
  response.automatic.checks[0].trials.push({kind: 'button', ordinal: 1, outcome: 'error'})
  assert.match(render(), /有些操作还需要你试一下.*报错/)
  assert.match(render(), /报错.*<summary>查看这次的 AI 点评<\/summary>.*区分空白输入.*留意边界/)
  assert.doesNotMatch(render(), /AI 推荐方案 B|AI 建议先看|两版都能显示|确认生成方案 C/)
  const advice = response.automatic.advice!
  advice.choice = 'A'
  assert.doesNotMatch(render(), /区分空白输入/)
  advice.choice = 'B'
  advice.runId = 'old'
  assert.doesNotMatch(render(), /区分空白输入/)
  advice.runId = version
  assert.doesNotMatch(render(true), /区分空白输入/)
  competition.status = 'partial'
  assert.doesNotMatch(render(), /区分空白输入/)
  checks[0].trials.length = 0
  assert.doesNotMatch(render(), /AI 推荐方案 B|AI 建议先看/)
})

test('双版代码建议在任务关闭、未选出、检查不匹配或版本过期时隐藏', () => {
  const {response, checks, version, render} = preview()
  response.automatic = {checks, version, advice: {
    choice: 'B', reason: '空白输入有提示', caution: '试用表单', model: null, runId: version,
  }}
  assert.match(render(), /AI 建议先看/)
  assert.doesNotMatch(render(true), /AI 建议先看/)
  const advice = response.automatic.advice!
  advice.choice = null
  assert.doesNotMatch(render(), /AI 建议先看/)
  advice.choice = 'B'
  advice.runId = 'old'
  assert.doesNotMatch(render(), /AI 建议先看/)
  advice.runId = version
  checks[1].slot = 'A'
  assert.match(render(), /方案变了，请刷新预览/)
  assert.doesNotMatch(render(), /AI 建议先看|AI 推荐方案 B/)
  checks[1].slot = 'B'
  response.automatic.checks[1].unconfirmed = true
  assert.doesNotMatch(render(), /AI 建议先看/)
})

test('一版异常退出后仍可试用，指出正常完成的版本，不能误作 AI 推荐或进入融合', () => {
  const {competition, render} = preview()
  competition.status = 'partial'
  competition.candidates[0].executions[0].status = 'failed'
  competition.candidates[0].executions[0].model = 'interrupted-model'
  competition.candidates[1].executions[0].model = 'completed-model'
  const partial = render()
  assert.match(partial, /方案 B 已完成，可以先试这一版/)
  assert.match(partial, /不能从中断处继续.*重新.*额度/)
  assert.match(partial, /方案 A 没有顺利完成.*部分结果.*开始试用/)
  assert.match(partial, /interrupted-model.*部分结果.*completed-model/)
  competition.candidates[0].executions[0].error = '执行超时'
  assert.match(render(), /方案 A 没有顺利完成.*已超时.*查看方案 A 的原因.*执行超时/)
  assert.doesNotMatch(partial, /AI 推荐方案|把两版的优点融成方案 C|采纳方案|确认复查并继续/)
  competition.candidates[1].executions[0].status = 'failed'
  assert.doesNotMatch(render(), /可以先试这一版/)
})

test('收尾超时且没有改动或预览时只展示另一版，不隐藏有实际改动的异常方案', () => {
  const {competition, response, render} = preview()
  competition.status = 'partial'
  const first = competition.candidates[0].executions[0]
  first.status = 'failed'
  first.error = 'Codex 已返回结果，但进程在 30 秒内未正常退出。'
  response.items[0] = {...response.items[0], error: '未找到可预览的静态网页。'}
  const html = render()
  assert.match(html, /方案 A 超时了.*没有改动文件.*只显示方案 B.*AI 没有比较或融合两版.*data-mode="single".*data-slot="B"/)
  assert.doesNotMatch(html, /data-slot="A"|确认复查并继续|未找到可预览的静态网页/)
  const staticNote = renderToStaticMarkup(createElement(RecoveryPrompt, {competition, disabled:false, onBusy: () => assert.fail(),
    stage:'pair', ready:'B', failed:'A', empty:true, staticOnly:true}))
  assert.match(staticNote, /方案 B 已完成，目前只能看页面布局.*要试按钮和筛选.*运行项目副本/)
  assert.doesNotMatch(staticNote, /可以先试这一版/)
  first.files = [{path:'app.py',status:'modified',patch:'change'}]
  assert.match(render(), /data-slot="A".*未找到可预览的静态网页/)
})

test('仅两版可试用且有完整超时凭证时提供续跑，明确展示调用上限与写入范围', () => {
  const {competition, response, render} = preview()
  competition.status = 'partial'
  competition.target = {branch: 'main', head: 'a'.repeat(40)}
  const [a, b] = competition.candidates.map(candidate => candidate.executions[0])
  for (const execution of [a, b]) {
    execution.files = [{path: 'Preview.tsx', status: 'added',
      patch: '--- /dev/null\n+++ b/Preview.tsx\n@@ -0,0 +1,1 @@\n+export default () => <p>测试</p>\n'}]
  }
  a.status = 'failed'
  a.agentId = 'codex'
  a.error = 'Codex 运行超过 15 分钟'
  a.nativeSessionId = '11223344-1234-1234-1234-112233445566'
  a.summary = '已生成页面'
  a.usage = {inputTokens: 5, outputTokens: 10}
  b.model = 'test-writer'
  const content = render()
  assert.match(content, /本机复查不消耗额度.*从点评 A 和 B 开始.*继续协作/)
  assert.match(content, /继续协作.*最多调用 AI 4 次.*test-writer.*最多新建两个项目副本/)
  assert.match(content, /截图留在本机.*不会自动重试、采纳或合并.*确认复查并继续/)
  assert.match(render(false, true), /<button [^>]*disabled=""[^>]*>确认复查并继续/)
  assert.doesNotMatch(render(true), /确认复查并继续/)
  response.items[0].executionId = 'expired'
  assert.doesNotMatch(render(), /确认复查并继续/)
  response.items[0].executionId = a.id
  response.automatic = {version:previewVersion(response.items)!,checks:response.items.map(({slot})=>({
    slot,ok:true,detail:'',trials:[],unconfirmed:slot==='A',
  }))}
  assert.doesNotMatch(render(), /确认复查并继续/)
  response.automatic = undefined
  const item = response.items[0]
  assert.ok('componentId' in item)
  item.componentId = undefined
  assert.doesNotMatch(render(), /确认复查并继续/)
})

function timedOutFusion() {
  const fixture = preview(true)
  const {competition, response} = fixture
  competition.target = {branch: 'main', head: 'a'.repeat(40)}
  const [a, b, c] = competition.candidates.map(candidate => candidate.executions[0])
  for (const execution of [a, b, c]) {
    execution.agentId = 'codex'
    execution.files = [{path: 'Preview.tsx', status: 'added',
      patch: '--- /dev/null\n+++ b/Preview.tsx\n@@ -0,0 +1,1 @@\n+export default () => <p>测试</p>\n'}]
  }
  b.model = 'fusion-writer'
  c.status = 'failed'
  c.error = 'Codex 已返回结果，但进程在 30 秒内未正常退出。'
  c.nativeSessionId = '11223344-1234-1234-1234-112233445566'
  c.summary = '已生成融合版'
  c.usage = {inputTokens: 10, outputTokens: 20}
  const sourceHashes = {A: 'a'.repeat(64), B: 'b'.repeat(64)}
  response.items[0].snapshotHash = sourceHashes.A
  response.items[1].snapshotHash = sourceHashes.B
  response.items[2].snapshotHash = 'c'.repeat(64)
  competition.fusion = {...competition.fusion!, ...c, slot: 'C', sourceHashes, checks: undefined, version: undefined}
  return fixture
}

test('融合超时后只允许复核当前三版，再按需调用至多两次，缺少凭据或预览时隐藏入口', () => {
  const {competition, response, render} = timedOutFusion()
  const html = render()
  assert.match(html, /方案 C 超时了.*不用重做 A、B、C.*不用再次点评 A 和 B/)
  assert.match(html, /本机复查不消耗额度.*从比较三版开始.*继续协作/)
  assert.match(html, /继续协作.*最多调用 AI 2 次.*这台电脑上检查三版.*超时记录会保留.*默认模型会比较三版，不改文件/)
  assert.match(html, /推荐版排版有问题.*fusion-writer.*新副本.*优化一次.*三版网页代码.*截图留在本机.*确认复查并继续/)
  assert.doesNotMatch(html, /最多调用 AI 4 次|确认生成方案 C|准备综合推荐|修复前后|已隐藏旧检查结果|三版都能显示/)
  assert.match(render(false, true), /<button [^>]*disabled=""[^>]*>确认复查并继续/)
  assert.doesNotMatch(render(true), /确认复查并继续/)
  const [a, b, c] = response.items
  assert.ok('componentId' in c)
  c.componentId = undefined
  assert.doesNotMatch(render(), /确认复查并继续/)
  c.componentId = 'componentC'
  response.items = [a, b]
  assert.doesNotMatch(render(), /确认复查并继续/)
  response.items = [a, b, c]
  a.snapshotHash = 'changed'
  assert.doesNotMatch(render(), /确认复查并继续/)
  a.snapshotHash = competition.fusion!.sourceHashes.A
  competition.candidates[2].executions[0].usage = null
  assert.doesNotMatch(render(), /确认复查并继续/)
})

test('融合复核通过后沿用三版，展示原超时记录及本机复核，不能重复续跑或显示修复对照', () => {
  const {competition, response, checks, render} = timedOutFusion()
  const candidate = competition.candidates[2]
  const first = candidate.executions[0]
  const recovered = {...first, id: 'local-check', status: 'succeeded' as const, recoveredFrom: first.id, error: null,
    nativeSessionId: null, usage: null, summary: '本机复核通过'}
  candidate.executions.push(recovered)
  response.items[2].executionId = recovered.id
  competition.fusion = {...competition.fusion!, ...recovered, slot: 'C', checks, version: previewVersion(response.items)}
  const html = render()
  assert.match(html, /准备综合推荐.*三版都能显示/)
  assert.doesNotMatch(html, /确认复查并继续|修复前后|部分结果/)
  const history = renderToStaticMarkup(createElement(CandidateResult, {candidate, fusion: competition.fusion}))
  assert.match(history, /本机复核通过.*进程在 30 秒内未正常退出.*本机复核通过 · 未调用模型/)
})

test('预览工具栏保留本机试用边界和显式启动，图标操作仍有可访问名称', () => {
  const {render} = preview()
  const initial = render()
  assert.match(initial, /检查交互.*aria-label="重新读取".*开始试用/)
  assert.match(initial, /只在这台电脑上试.*不启动项目.*不联网.*请勿输入敏感信息.*不调用 AI/)
  assert.doesNotMatch(initial, /<iframe/)
  const board = renderToStaticMarkup(createElement(PreviewBoard, {
    views: [{slot: 'A', name: '示例模型', page: {srcDoc: frameDocument('<p>示例</p>'), limited: false},
      interact: () => assert.fail('静态渲染不能触发操作')}],
  }))
  assert.match(board, /width="1100".*height="720"/)
  assert.doesNotMatch(board, /预览尺寸|手机|preview-devices/)
  assert.match(board, /输入的内容只用于这台电脑上的试用.*请勿填写敏感信息.*示例模型.*可交互.*aria-label="放大方案 A"/)
})

test('两份可交互预览即可进入融合，不依赖自动协作或点评，明确确认发送与独立写入', () => {
  const {render, response, competition} = preview()
  const html = render()
  assert.match(html, /把两版的优点融成方案 C.*无需先做点评.*选填.*maxLength="2000"/i)
  assert.match(html, /测试引擎 test-model · low.*方案 C 模型/)
  assert.match(html, /使用一次账号配额.*任务目标、检查标准、两版预览源码、交互检查摘要和补充要求.*不发送截图.*独立工作区写入 C.*不会自动合并/)
  assert.match(html, /<button type="button" class="primary" aria-describedby="[^"]+">确认生成方案 C/)
  assert.match(render(false, true), /disabled="">确认生成方案 C/)
  assert.doesNotMatch(render(true), /确认生成方案 C/)
  competition.status = 'partial'
  assert.doesNotMatch(render(), /确认生成方案 C/)
  competition.status = 'succeeded'
  competition.acceptance = {id: 'suite'} as Competition['acceptance']
  assert.doesNotMatch(render(), /确认生成方案 C/)
  competition.acceptance = undefined
  response.items[1] = sources[1]
  assert.doesNotMatch(render(), /确认生成方案 C/)
})

test('融合仅展示当前源码对应的代码与视觉建议，检查报错或未能确认修复时禁用融合', () => {
  const {render, checks, version, response} = preview()
  const code = {choice: 'B', reason: '处理空内容', caution: '错误提示', model: '模型甲', runId: version}
  response.reviews = {code, visual: {...code, size: 'phone', choice: 'A', reason: '布局紧凑', caution: '<script>警告</script>'}}
  response.automatic = {checks, version, advice: code}
  assert.match(render(), /代码 · 推荐 B.*处理空内容.*历史首屏 · 推荐 A.*布局紧凑.*&lt;script&gt;警告.*以上点评文字/)
  response.reviews.visual!.runId = 'old'
  assert.doesNotMatch(render(), /布局紧凑|历史首屏 · 推荐/)
  response.automatic.checks[1].unconfirmed = true
  assert.doesNotMatch(render(), /确认生成方案 C/)
  response.automatic.checks[1].unconfirmed = false
  response.automatic.checks[0].trials.push({kind: 'button', ordinal: 1, outcome: 'error'})
  assert.doesNotMatch(render(), /确认生成方案 C/)
  response.items[1].snapshotHash = 'changed'
  assert.doesNotMatch(render(), /处理空内容|布局紧凑|以上点评文字|自动协作结果|AI 建议先看/)
})

test('已生成 C 时展示三版交互报告，文件变化后隐藏旧报告，禁止再次融合', () => {
  const {render, response, competition} = preview(true)
  assert.match(render(), /融合后复查结果.*三版都能显示.*对比三版网页.*preview-trio.*融合 C/)
  assert.doesNotMatch(render(), /确认生成方案 C|准备截图|比较代码/)
  response.items[2].snapshotHash = 'changed'
  assert.doesNotMatch(render(), /融合后复查结果|三版都能显示|确认生成方案 C/)
  assert.match(render(), /已隐藏旧检查结果.*检查交互/)
  assert.doesNotMatch(render(false,true),/点「检查交互」/)
  for (const item of response.items) if ('componentId' in item) delete item.componentId
  assert.match(render(),/已隐藏旧检查结果/)
  assert.doesNotMatch(render(),/点「检查交互」|>检查交互<|可以再试一次/)
  const history = renderToStaticMarkup(createElement(CandidateResult, {candidate: competition.candidates[2], fusion: competition.fusion}))
  assert.match(history, /补充要求.*沿用标签样式/)
  assert.doesNotMatch(history, /验收套件/)
  const board = renderToStaticMarkup(createElement(PreviewBoard, {storageKey: 'trio', views: ['A', 'B', 'C'].map(slot => ({
    name: '模型', slot, page: {srcDoc: frameDocument('<h1>页面</h1>'), limited: false},
  }))}))
  assert.equal(board.match(/<iframe/g)?.length, 3)
  assert.match(board, /放大方案 A.*放大方案 B.*放大方案 C.*更喜欢 C/)
})

test('文件变化后已重新检查时，提示本次结果，不再指向已收起的操作', () => {
  const html = renderToStaticMarkup(createElement(PreviewBoard,{changedFusion:true,
    views:[{slot:'A',name:'测试',page:{srcDoc:frameDocument('当前页面'),limited:false}}]}))
  assert.match(html,/已隐藏旧检查结果.*本次检查/)
  assert.doesNotMatch(html,/检查交互|可以再试一次/)
})

test('综合推荐置顶，仅同一版本、三版复查完整且成功时可准备，失效后同时隐藏结论', () => {
  const {render, response, competition, version} = preview(true)
  const initial = render()
  assert.match(initial, /综合推荐.*先在本机准备，确认后才发送.*准备综合推荐.*<details class="trio-checks".*对比三版网页/)
  assert.match(initial, /三版电脑首屏/)
  assert.doesNotMatch(initial, /截图尺寸|预览尺寸|手机/)
  assert.doesNotMatch(initial, /确认发送并获取推荐|AI 推荐方案/)
  assert.match(render(false, true), /disabled="">准备综合推荐/)
  assert.doesNotMatch(preview().render(), /准备综合推荐/)
  response.recommendation = {choice: 'A', size: 'desktop', model: null, runId: version, reason: '画面清晰', caution: '核对边界',
    comparison: response.items.map(({slot}) => ({slot, visual: '首屏易读', code: '交互反馈'}))}
  assert.match(render(), /AI 推荐方案 A.*电脑首屏.*三版都能显示.*preview-recommended.*方案 A.*AI 推荐/)
  assert.doesNotMatch(render(true), /综合推荐|画面清晰|AI 推荐/)
  response.recommendation.runId = 'old'
  assert.doesNotMatch(render(), /画面清晰|AI 推荐/)
  response.recommendation.runId = version
  competition.fusion!.status = 'failed'
  assert.doesNotMatch(render(), /综合推荐|画面清晰|AI 推荐/)
  competition.fusion!.status = 'succeeded'
  const checks = competition.fusion!.checks!
  checks[1].trials.push({kind: 'text', ordinal: 1, outcome: 'empty'})
  assert.doesNotMatch(render(), /综合推荐|画面清晰|AI 推荐/)
  checks[1].trials.length = 0
  checks[2].slot = 'A'
  assert.doesNotMatch(render(), /综合推荐|画面清晰|AI 推荐/)
  checks[2].slot = 'C'
  response.items[2].snapshotHash = 'new'
  assert.doesNotMatch(render(), /综合推荐|画面清晰|AI 推荐/)
})

const iteration: WebIteration = {id: 'copy', number: 1, baseId: 'C', request: '手机上把标题排成一行',
  path: 'desktop/copy', model: 'test-model', reasoningEffort: 'low', startedAt: '2026-12-13T09:00:00Z',
  finishedAt: '2026-12-13T09:02:00Z', status: 'succeeded', error: null,
  check: {slot: '优化 1', ok: true, detail: '', trials: [{kind: 'button', ordinal: 1, outcome: 'changed'}]}}

test('采纳版首屏只提示本版未确认的操作和本版电脑排版，忽略旧推荐和其他版', () => {
  const {response,checks,version,render} = preview(true)
  const clean = {desktop:{controls:1,headings:1,textLength:80,issues:[]}}
  response.versions = {revision:2,adopted:'C',iterations:[]}
  response.recommendation = {choice:'A',reason:'考虑布局',caution:'留意边界',model:null,size:'layout',runId:version,
    layouts:{A:clean,B:clean,C:{desktop:{...clean.desktop,issues:[{kind:'contrast',count:2}]}}},
    comparison:response.items.map(({slot})=>({slot,visual:'首屏',code:'反馈'}))}
  checks[2].trials.push({kind:'button',ordinal:2,outcome:'unchanged'})
  const adopted = render()
  assert.match(adopted,/已采纳方案 C.*点击第 2 个按钮.*没看到变化.*电脑首屏.*对比.*试用网页.*导出成品/)
  response.recommendation.runId = 'expired'
  assert.doesNotMatch(render(),/电脑首屏有 2 处/)
  response.recommendation.runId = version
  response.versions.adopted = 'A'
  assert.doesNotMatch(render(),/class="adopted-review"/)
  response.versions.adopted = 'C'
  response.items[2].snapshotHash = 'changed'
  assert.doesNotMatch(render(),/class="adopted-review"|导出成品/)
})

test('优化版采纳后仅使用本轮优化的检查和优化后排版，旧版的风险或未采纳的建议不冒充当前问题', async () => {
  const {layoutReport} = await import('../server/layout-analysis.ts')
  const {response,checks,render} = preview(true)
  const clear = {desktop:{controls:1,headings:1,textLength:80,issues:[]}}
  const clipped = {desktop:{...clear.desktop,issues:[{kind:'clipped' as const,count:1}]}}
  const next = {...iteration,layout:layoutReport(clear,clipped)}
  response.versions = {revision:3,adopted:'C',iterations:[next]}
  assert.doesNotMatch(render(),/class="adopted-review"/)
  checks[2].trials.push({kind:'button',ordinal:3,outcome:'unchanged'})
  next.check = {...iteration.check!, trials:[{kind:'text',ordinal:1,outcome:'input-only'}]}
  response.versions.adopted = next.id
  const first = render().split('导出成品')[0]
  assert.match(first,/已采纳优化 1.*第 1 个输入框.*只有输入或选择变了.*首屏.*试用网页/)
  assert.doesNotMatch(first,/第 3 个按钮/)
  next.check = iteration.check
  next.layout = layoutReport(clipped,clear)
  assert.doesNotMatch(render(),/class="adopted-review"/)
  response.versions.iterations[0] = {...iteration,layoutError:'首屏复查未完成。'}
  const notice = render()
  assert.match(notice,/已采纳优化 1.*首屏.*未完成.*首屏排版检查.*导出成品/)
  assert.equal(notice.match(/首屏复查未完成/g)?.length,1)
  response.versions.iterations[0] = {...iteration,layoutError:'首屏复查未完成。',finishedAt:null}
  assert.doesNotMatch(render(),/class="adopted-review"|导出成品/)
})

test('网页采纳可直接选推荐或另选两版，工作区变化、抽查失败和任务关闭时隐藏入口', () => {
  const {response, checks, render, version} = preview(true)
  response.versions = {revision: 0, iterations: []}
  response.recommendation = {choice: 'C', reason: '入口清楚', caution: '注意标题', model: '模型', runId: version, size: 'phone',
    comparison: response.items.map(({slot}) => ({slot, visual: '首屏', code: '反馈'}))}
  assert.match(render(), /AI 推荐方案 C.*class="primary">采纳方案 C.*采纳方案 A.*采纳方案 B.*只在本任务保存选择，不合并到原项目/)
  assert.match(render(), /去选版本.*网页并排预览.*采纳网页版本.*采纳方案 C/)
  assert.doesNotMatch(render(), /确认生成优化版|点选修改|导出成品|更喜欢|保存选择并查看改动/)
  assert.match(render(false, true), /disabled="">采纳方案 C/)
  assert.doesNotMatch(render(true), /采纳方案/)
  response.recommendation.choice = null
  assert.match(render(), /采纳方案 A.*采纳方案 B.*采纳方案 C/)
  checks[0].ok = false
  assert.doesNotMatch(render(), /采纳方案/)
  checks[0].ok = true
  response.items[2].snapshotHash = 'new'
  assert.doesNotMatch(render(), /采纳方案/)
})

test('采纳后展示继续修改的基础版本、写入和发送范围，无要求时不能启动优化', () => {
  const {response, render} = preview(true)
  response.versions = {revision: 1, adopted: 'C', iterations: []}
  const html = render()
  assert.match(html, /已采纳方案 C.*继续优化 · 方案 C.*你想改什么.*maxLength="2000".*调整模型.*test-model · low/i)
  assert.match(html, /任务目标、检查标准、方案 C的预览源码和修改要求.*一次账号配额.*独立工作区.*本机检查交互.*由你决定是否采纳/)
  assert.match(html, /disabled="" aria-describedby="[^"]+">确认生成优化版/)
  assert.match(html, /切换版本与查看记录.*采纳方案 A.*采纳方案 B.*查看原始三版的综合推荐.*preview-adopted/)
  assert.match(html, /你想改什么.*基于方案 C.*追加修改要求.*深色配色.*放大按钮.*精简首屏.*调整模型/)
  assert.match(html, /aria-haspopup="dialog"[^>]*>.*点选修改/)
  assert.match(html, /导出成品.*只导出已采纳的方案 C.*网页和源码 ZIP/)
  assert.doesNotMatch(html, /<details class="version-improve"|<button type="submit"/)
  assert.doesNotMatch(html, /更喜欢|采纳优化 1|停止优化/)
})

test('只恢复当前采纳版的修改要求，展示发送范围，外部锁定时不能操作', () => {
  const {response, render, version} = preview(true)
  const key = draftKey('task', 'round', version, 'C')
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: {
    getItem: (name: string) => name === key ? '换成深色 <script>测试</script>' : null,
  }})
  try {
    response.versions = {revision: 4, adopted: 'C', iterations: [iteration]}
    const html = render()
    assert.match(html, /试用网页.*<textarea[^>]*>换成深色 &lt;script&gt;测试&lt;\/script&gt;<\/textarea>/)
    assert.match(html, /不附带历史对话或截图.*请勿填写敏感信息.*确认生成优化版.*返回修改.*查看这次的修改要求/)
    assert.doesNotMatch(html, /<script>|<button[^>]*disabled[^>]*>确认生成优化版/)
    const locked = render(false, true)
    assert.match(locked, /aria-haspopup="dialog" disabled=""[^>]*>.*点选修改/)
    assert.match(locked, /<textarea[^>]*disabled/)
    assert.match(locked, /<button[^>]*disabled[^>]*>确认生成优化版/)
    response.versions.adopted = 'A'
    const alternate = render()
    assert.match(alternate, /基于方案 A.*<textarea[^>]*><\/textarea>/)
    assert.doesNotMatch(alternate, /&lt;script&gt;测试|不附带历史对话或截图/)
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
})

test('点选草稿只在原采纳版显示，恢复时仍要填要求，定位也计入字数', () => {
  const {response, render, version} = preview(true)
  const key = draftKey('task', 'round', version, 'C')
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const target = JSON.stringify({kind: '标题', size: 'desktop', path: 'main > h1', label: ''})
  let draft = ''
  Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: {
    getItem: (name: string) => name === key ? draft : name === key + '.target' ? target : null,
  }})
  try {
    response.versions = {revision: 4, adopted: 'C', iterations: [iteration]}
    assert.match(render(), /电脑 · 标题.*main &gt; h1.*重新点选.*disabled="" aria-describedby="[^"]+">确认生成优化版/)
    draft = '放大一点'
    assert.doesNotMatch(render(), /disabled="" aria-describedby="[^"]+">确认生成优化版/)
    draft = '字'.repeat(2000)
    assert.match(render(), /含定位信息已超出.*disabled="" aria-describedby="[^"]+">确认生成优化版/)
    response.versions.adopted = iteration.id
    assert.doesNotMatch(render(), /电脑 · 标题|重新点选|含定位信息已超出/)
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
})

test('执行中、检查中与失败的优化均不可采纳，只有运行中的优化提供停止', () => {
  const {response, render} = preview(true)
  const item: WebIteration = {...iteration, check: undefined, status: 'running', finishedAt: null}
  response.versions = {revision: 2, adopted: 'C', iterations: [item]}
  assert.match(render(), /正在优化 · 优化 1.*停止优化.*手机上把标题排成一行.*test-model.*disabled="">采纳方案 A/)
  assert.doesNotMatch(render(), /确认生成优化版|点选修改|导出成品|采纳优化 1/)
  item.status = 'verifying'
  assert.match(render(), /正在本机检查交互/)
  assert.doesNotMatch(render(), /停止优化|确认生成优化版|采纳优化 1/)
  item.status = 'failed'
  item.finishedAt = iteration.finishedAt
  item.error = '检查未通过 <script>警告</script>'
  assert.match(render(), /已采纳方案 C.*优化未通过.*&lt;script&gt;警告.*取回修改要求.*确认生成优化版/)
  assert.doesNotMatch(render(), /停止优化|采纳优化 1|<script>/)
})

test('新版本先展示对比，保留当前选择，已采纳的优化可继续修改并从历史中查看', () => {
  const {response, render} = preview(true)
  response.versions = {revision: 3, adopted: 'C', iterations: [iteration]}
  assert.match(render(), /已采纳方案 C.*优化版本对比.*优化 1 · 基于方案 C.*采纳优化 1.*查看原始三版.*手机上把标题排成一行.*正在读取优化前后的页面/)
  assert.match(render(), /复用要求.*当前修改基于方案 C.*先采纳这一版/)
  response.versions.adopted = iteration.id
  assert.match(render(), /已采纳优化 1.*继续优化 · 优化 1.*确认生成优化版.*采纳方案 C/)
  assert.doesNotMatch(render(), />采纳优化 1</)
  response.versions.iterations.push({...iteration, id: 'copy-two', baseId: iteration.id, number: 2})
  assert.match(render(), /优化 1 · 基于方案 C.*查看对比.*优化 2 · 基于优化 1.*采纳优化 2/)
  response.versions.iterations[1].check = {...iteration.check!, unconfirmed: true}
  assert.doesNotMatch(render(), /采纳优化 2/)
})
