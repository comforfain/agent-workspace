import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {Competition} from '../server/competition-store.ts'
import {checkVersion,type LocalReport} from '../shared/local-checks.ts'
import {resultVerdict} from '../web/result-verdict.ts'
import {loadComponent} from './render-component.ts'

const {ChangeLine, ComparisonChanges, ResultGuide} = await loadComponent<typeof import('../web/result-brief.tsx')>('web/result-brief.tsx')
const {FileComparison} = await loadComponent<typeof import('../web/change-compare.tsx')>('web/change-compare.tsx')
const {ResultActions} = await loadComponent<typeof import('../web/result-actions.tsx')>('web/result-actions.tsx')
const files = [{path:'list.ts',status:'modified' as const},{path:'<old>.html',status:'deleted' as const}]
const hash = 'f'.repeat(64)
const inventory = {status:'complete' as const,missingCount:0,samples:[]}
const checkedAt = '2026-12-15T07:00:00Z'
const local:LocalReport = {slot:'A',version:checkVersion,snapshotHash:hash,checkedAt,
  checks:[{id:'markdown-count',file:'list.ts',label:'统计任务',status:'pass',detail:'正常'}]}
const facts = {slot:'A',hash,local,inventory}
const choices = ['A','B'].map(slot => ({slot,target:{taskId:'t',mode:'competition' as const,
  candidateId:slot,executionId:'run-'+slot,snapshotHash:hash}}))
const competition = {taskId:'t',finishedAt:checkedAt,candidates:choices.map(({slot,target}) => ({
  slot,id:target.candidateId,executions:[
    {id:'past',status:'succeeded',finishedAt:checkedAt,files,summary:'修改了旧列表'},
    {id:target.executionId,status:slot === 'A' ? 'succeeded' : 'failed',finishedAt:checkedAt,files,
      summary:slot === 'A' ? '新增状态筛选' : '增加时间排序'},
  ],
}))} as unknown as Competition

test('文件数以记录为准，计划不展示，文件名按文本处理', () => {
  const line = (summary:string) => renderToStaticMarkup(createElement(ChangeLine,{changes:{files,summary}}))
  assert.match(line('新增状态筛选'),/助手说明.*新增状态筛选.*改动 2 个文件.*修改 1 个.*删除 1 个/)
  assert.match(line('我会新增筛选'),/<bdi>&lt;old&gt;.html<\/bdi>/)
  assert.doesNotMatch(line('我会新增筛选'),/助手说明|<old>|我会/)
  assert.equal(renderToStaticMarkup(createElement(ChangeLine,{changes:{files:[],summary:'新增状态筛选'}})),'')
})

test('只展示本轮成功执行的说明，不能混用旧版、其他任务或另一位助手的结果', () => {
  const render = (options:typeof choices) => renderToStaticMarkup(createElement(ComparisonChanges,{competition,choices:options}))
  assert.match(render(choices),/方案 A.*新增状态筛选/)
  assert.doesNotMatch(render(choices),/旧列表|方案 B|时间排序/)
  const a = choices[0]
  for (const override of [{executionId:'past'},{taskId:'other'},{candidateId:'B'},{snapshotHash:''}]) {
    assert.equal(render([{slot:'A',target:{...a.target,...override}}]),'')
  }
  assert.equal(render([{...a,slot:'B'}]),'')
})

test('对照入口区分方案，未打开时不渲染源文件，只有文件名的旧记录保留清单', () => {
  const paper = {...files[0],patch:'@@ -1 +1 @@\n-原来的标题\n+新的标题'}
  const render = (items:typeof files) => renderToStaticMarkup(createElement(ChangeLine,{
    changes:{files:items,summary:''},slot:'B',hideSlot:true,
  }))
  assert.match(render([paper]),/aria-haspopup="dialog" aria-label="查看方案 B 的改动前后"/)
  assert.doesNotMatch(render([paper]),/原来的标题|新的标题|<dialog|change-slot/)
  assert.match(render(files),/改动文件清单/)
  assert.doesNotMatch(render(files),/改动前后/)
})

test('网页标签和路径一律转义，原文不会执行或加载外部资源', () => {
  const file = {path:'<unsafe>.html',status:'modified' as const,
    patch:'@@ -1 +1,2 @@\n-<h1>原来</h1>\n+<img src="外部资源">\n+<script>变更</script>'}
  const html = renderToStaticMarkup(createElement(FileComparison,{file}))
  assert.match(html,/&lt;unsafe&gt;\.html.*1 处改动.*改动前.*&lt;h1&gt;.*原来.*改动后.*&lt;img.*&gt;\n&lt;script&gt;/)
  assert.doesNotMatch(html,/<script|<img|<iframe|<h1|<unsafe>/)
})

test('删除的文件和超过预览上限的文件有独立提示', () => {
  const file = {...files[1],patch:'@@ -1 +0,0 @@\n-删除前的文字'}
  const render = (truncated:boolean) => renderToStaticMarkup(createElement(FileComparison,{file:{...file,truncated}}))
  assert.match(render(false),/删除前的文字.*文件已删除/)
  assert.match(render(true),/记录不完整/)
  assert.doesNotMatch(render(true),/删除前的文字|文件已删除|处改动/)
})

test('读取写入记录时仍能看文件和预览，验收位置在预览之后，首屏不触发操作', () => {
  const unused = () => assert.fail('不能启动操作')
  const html = renderToStaticMarkup(createElement(ResultActions,{taskId:'t',competition,choices:[choices[0]],
    disabled:false,onBusy:unused,openTask:unused},createElement('div',{},'页面预览')))
  assert.match(html,/新增状态筛选.*页面预览.*id="result-review".*正在查看原项目/)
  assert.doesNotMatch(html,/可以考虑|已用到原项目|确认修改/)
})

test('查看修复前后保留同一份状态并隐藏验收入口，切换执行或文件快照才重建状态', () => {
  const props = {taskId:'t',projectId:'project',competition,choices,disabled:false,onBusy:unused,openTask:unused,
    children:() => createElement('div',{key:'preview'},'网页内容'),afterReview:() => createElement('div',{key:'actions'},'选版操作')}
  const normal = ResultActions(props)
  const comparing = ResultActions({...props,comparingRepair:true})
  assert.equal(normal.type,comparing.type)
  assert.equal(normal.key,comparing.key)
  assert.match(renderToStaticMarkup(normal),/新增状态筛选.*网页内容.*id="result-review".*选版操作/)
  assert.equal(renderToStaticMarkup(comparing),'<div>网页内容</div>')
  for (const change of [{executionId:'next'}, {snapshotHash:'other'}, {candidateId:'another'}]) {
    const changed = choices.map(item => item.slot === 'B' ? {...item,target:{...item.target,...change}} : item)
    assert.notEqual(normal.key,ResultActions({...props,choices:changed}).key)
  }
})

type Props = Parameters<typeof ResultGuide>[0]
function guide(overrides:Partial<Props> = {}) {
  const props:Props = {slot:'A',verified:true,checking:false,failed:false,canCheck:true,
    repair:false,deleted:false,verdict:resultVerdict(facts),inputs:[],...overrides}
  return renderToStaticMarkup(createElement(ResultGuide,props))
}

test('首屏接着改跟随选中方案，未选版、验收异常或写入后不能沿用副本入口', () => {
  const props = {editAgain:unused}
  assert.match(guide(props),/接着改/)
  const inputs = [facts,{...facts,slot:'B'}]
  assert.match(guide({...props,slot:'B',inputs}),/接着改方案 B/)
  for (const condition of [{slot:'',inputs},{checking:true},{failed:true},{operationError:true},
    {state:'rolled_back' as const},{state:'merged' as const},{repair:true,prepare:unused}]) {
    assert.doesNotMatch(guide({...props,...condition}),/接着改/)
  }
})

test('只有本次功能验收通过才给出采用建议，旧验收、删除、未覆盖或中途失败都不显示绿灯', () => {
  assert.match(guide(),/data-tone="ok".*可以考虑用这版.*href="#result-review"/)
  const cases:[Partial<Props>,RegExp][] = [
    [{verified:false,check:unused},/不用 AI 额度.*一键验收/],[{canCheck:false},/已有的检查记录/],[{checking:true},/正在检查/],
    [{deleted:true},/确认删除/],[{failed:true,repair:true},/没能完成验收/],
    [{verdict:resultVerdict({...facts,review:'uncertain'})},/B 还有疑问/],
    [{verdict:resultVerdict({...facts,review:'changes'}),repair:true},/建议先修好.*B 建议修改/],
    [{verdict:resultVerdict({...facts,local:{...local,checks:[{...local.checks[0],id:'syntax'}]}})},/还没试过/],
  ]
  for (const [props,expected] of cases) {
    assert.match(guide(props),expected)
    assert.doesNotMatch(guide(props),/可以考虑|data-tone="ok"/)
  }
})

test('采用、撤销、写入中断优先展示实际记录，不再给出采用建议', () => {
  assert.match(guide({state:'merged'}),/方案 A 已用到原项目.*当时保存/)
  assert.match(guide({state:'rolled_back',repair:true}),/这次修改已撤销/)
  assert.match(guide({state:'interrupted',checking:true}),/还不能确定原项目是否改过/)
  for (const state of ['merged','rolled_back','interrupted'] as const) {
    assert.doesNotMatch(guide({state,slot:undefined}),/undefined|可以考虑|data-tone="ok"/)
  }
})

test('采用后的首屏标明副本检查来源，只有复查过才显示当时采用版本的验收', () => {
  const applied = {state:'merged' as const,slot:'A',verified:false,current:local,hash,copyReviewed:true}
  assert.match(guide(applied),/采用前的副本记录.*采用前的副本验收.*dateTime="2026-12-15T07:00:00Z"/)
  assert.doesNotMatch(guide(applied),/本次验收|检查结果只对应当时保存|本机自动检查/)
  assert.match(guide({...applied,copyReviewed:false}),/采用前的自动检查/)
  assert.match(guide({...applied,verified:true}),/当时保存的版本.*本次验收/)
  for (const change of [{state:'rolled_back' as const},{state:'interrupted' as const},{checking:true},{failed:true},{hash:'other'}]) {
    assert.doesNotMatch(guide({...applied,...change}),/采用前的副本验收|dateTime=|统计任务通过/)
  }
})

test('采用后区分历史副本问题与已采用版的问题，只有记录完整时才列出本机提交', () => {
  const applied = {state:'merged' as const,slot:'A',hash,current:local,check:unused,prepare:unused,
    previewChange:unused,receipt:{status:'merged' as const,mergeCommit:'a'.repeat(40),rollbackCommit:null,pendingCommit:null}}
  const verdict = resultVerdict({...facts,applied:true,local:broken})
  const prior = guide({...applied,current:broken,verdict,verified:false,repair:true})
  assert.match(prior,/采用前.*统计任务.*没通过.*验收已采用版本/)
  assert.match(prior,/查看本机版本记录.*采用提交.*a{40}/)
  assert.doesNotMatch(prior,/验收已采用版本.*验收已采用版本|已采用版.*已经通过/)
  const actual = guide({...applied,current:broken,verdict,repair:true})
  assert.match(actual,/统计任务.*没通过.*准备修复.*查看撤销范围/)
  assert.doesNotMatch(actual,/采用前的副本记录/)
  const rolled = guide({...applied,state:'rolled_back',receipt:{...applied.receipt,status:'rolled_back',rollbackCommit:'b'.repeat(40)}})
  assert.match(rolled,/这次修改已撤销.*采用提交.*a{40}.*撤销提交.*b{40}/)
  assert.doesNotMatch(rolled,/验收已采用版本|反馈新问题|查看撤销范围/)
  assert.doesNotMatch(guide({...applied,state:'interrupted'}),/a{40}|查看本机版本记录|反馈新问题/)
  assert.doesNotMatch(guide({...applied,canCheck:false,verified:false}),/验收已采用版本/)
})

test('两版都验收且可比时才建议先试哪版，选定后只评价正在看的那版', () => {
  const a = {slot:'A',hash,inventory,fresh:local}
  const b = {slot:'B',hash,inventory,fresh:{...local,slot:'B',checks:[{...local.checks[0],status:'fail' as const}]}}
  assert.match(guide({slot:'',inputs:[a,b]}),/建议先试方案 A.*方案 B.*没通过/)
  assert.match(guide({slot:'',inputs:[a,{...b,error:'出错'}]}),/data-tone="warn".*重新验收方案 B/)
  assert.match(guide({slot:'',inputs:[a,{...b,fresh:undefined}]}),/下一步，验收方案 B/)
  assert.match(guide({inputs:[a,b]}),/方案 A · 可以考虑用这版/)
})

const broken = {...local,checks:[{...local.checks[0],status:'fail' as const}]}
const unused = () => assert.fail('显示检查结果不能发起修复或代选方案')

test('首屏给出本机实际看到的效果并点名复测项，缺项、失败、已撤销时不误报通过', () => {
  const check = {...local.checks[0],detail:'17 个计数示例都符合预期。'}
  const current = {...local,checks:[check]}
  const props = {current,hash,priorReports:[{...broken,snapshotHash:'before'}],choose:unused}
  const html = guide(props)
  assert.match(html,/统计任务.*复测通过.*17 个计数示例都符合预期。/)
  assert.doesNotMatch(html,/上次没通过的 1 项，这次有 1 项通过/)
  for (const patch of [{hash:'other'},{checking:true},{failed:true},{operationError:true},{state:'rolled_back' as const}]) {
    assert.doesNotMatch(guide({...props,...patch}),/复测通过|17 个计数示例/)
  }
  const replaced = {...current,checks:[{...check,file:'other.ts'}]}
  const pending = guide({...props,current:replaced,verdict:resultVerdict({...facts,local:replaced,pendingFollowUp:true})})
  assert.match(pending,/上次.*统计任务.*没测到/)
  assert.doesNotMatch(pending,/17 个计数示例|复测通过|可以考虑用这版/)
})

test('首屏对比保留各自的实测表现，明确失败只在对应版本点出一次', () => {
  const a = {...local,checks:[{...local.checks[0],detail:'17 个计数示例都符合预期。'}]}
  const b = {...broken,slot:'B',checks:[{...broken.checks[0],detail:'空行被算成任务。'}]}
  const html = guide({slot:'',verified:false,choose:unused,inputs:[
    {slot:'A',hash,inventory,previous:a},{slot:'B',hash,inventory,previous:b}]})
  assert.match(html,/方案 A · 本机自动检查.*17 个计数示例都符合预期。.*方案 B · 本机自动检查.*发现的问题.*空行被算成任务。/)
  assert.equal(html.split('空行被算成任务。').length,2)
  const code = {...b.checks[0],slot:'A',fix:'检查 countTasks 对这个例子的处理，保留原有输入输出格式。'}
  const simple = guide({hash,current:{...local,checks:[code]},repair:true,verdict:resultVerdict({...facts,local:broken})})
  assert.match(simple,/空行被算成任务。.*修正这类输入的任务数量/)
  assert.doesNotMatch(simple,/countTasks/)
})

test('首屏点出检查范围，未试过功能或跳过检查时不突出采用操作', () => {
  const syntax = {...local,checks:[{...local.checks[0],id:'syntax',label:'文件语法'}]}
  const props = {current:syntax,hash,verdict:resultVerdict({...facts,local:syntax}),check:unused,previewChange:unused}
  const fileOnly = guide({...props,verified:false})
  assert.match(fileOnly,/文件检查通过了.*下一步.*一键验收.*效果如何.*只检查了文件.*要留意.*还没试过/)
  assert.doesNotMatch(fileOnly,/试过的功能正常|可以考虑用这版/)
  assert.doesNotMatch(guide(props),/预览采用改动|可以考虑用这版/)
  const skipped = {...local,checks:[{...local.checks[0],status:'skip' as const}]}
  assert.match(guide({...props,current:skipped,verdict:resultVerdict({...facts,local:skipped})}),/还要核实「统计任务」/)
  assert.doesNotMatch(guide({...props,hash:'old',verified:false}),/只检查了文件|要留意/)
})

test('助手单列的失败不算成本机失败，默认隐藏原文，不自动建议修复或采用', () => {
  const changeFor = (slot:string) => createElement(ChangeLine,{key:slot,changes:{files,summary:'新增搜索框。\n- **未通过**：private-output <script>'}})
  const verdict = resultVerdict({...facts,assistantIssue:true})
  assert.deepEqual(verdict.repair,[])
  const props = {current:local,hash,changeFor,assistantIssue:true,verdict,check:unused,previewChange:unused}
  for (const verified of [false,true]) {
    const html = guide({...props,verified})
    assert.match(html,/助手提到有检查没通过.*查看助手标为“未通过”的说明.*统计任务通过/)
    assert.doesNotMatch(html,/private-output|<script>|可以考虑用这版|准备修复|预览采用改动|一键验收|href="#result-review"/)
  }
  assert.match(guide({...props,state:'merged'}),/已用到原项目.*助手提到有检查没通过/)
  assert.doesNotMatch(guide({...props,state:'rolled_back'}),/助手提到|查看助手标为/)
})

test('两版建议和主操作指向同一版本，网页与试用问题不会被验收按钮盖住', () => {
  const a = {slot:'A',hash,fresh:local,inventory}
  const b = {slot:'B',hash,inventory}
  const props = {slot:'',verified:false,choose:unused,check:unused}
  const partial = guide({...props,inputs:[a,b]})
  assert.match(partial,/下一步，验收方案 B.*aria-describedby="compare-scope".*验收方案 B/)
  assert.doesNotMatch(partial,/验收两版|查看 A 的问题/)
  const retry = guide({...props,inputs:[{...a,fresh:undefined,error:'中断'},b]})
  assert.match(retry,/请重新验收方案 A.*重新验收方案 A/)
  const web = guide({...props,hasBoard:true,inputs:[a,{...b,preview:'issue'}]})
  assert.match(web,/网页操作.*href="#result-preview" data-main="true".*看页面效果/)
  const trial = guide({...props,onFeedback:unused,inputs:[a,{...b,trial:'issue'}]})
  assert.match(trial,/试用方案 B.*data-main="true".*查看 B 的反馈/)
  const note = guide({...props,inputs:[a,{...b,assistantIssue:true}]})
  assert.match(note,/方案 B 的助手提到有检查没通过/)
  for (const html of [web,trial,note]) assert.doesNotMatch(html,/验收两版|建议先试|自动检查发现了问题/)
})

test('打开具体版本仍解释先试哪版和原因，没有可比结果时不推荐', () => {
  const a = {slot:'A',hash,inventory,fresh:local}
  const b = {slot:'B',hash,inventory,fresh:{...broken,slot:'B'}}
  const html = guide({slot:'B',inputs:[a,b],choose:unused,repair:true,verdict:resultVerdict({...facts,local:broken})})
  assert.match(html,/本机对比.*建议先试方案 A.*相同的功能.*A 试过的操作都正常.*B 的「统计任务」没通过.*看方案 A/)
  const tie = guide({inputs:[a,{...b,fresh:{...local,slot:'B'}}]})
  assert.match(tie,/本机对比.*没测出差别/)
  assert.doesNotMatch(tie,/建议先试/)
  for (const patch of [{checking:true},{failed:true},{operationError:true},{state:'merged' as const},
    {inputs:[a,{...b,trial:'issue' as const}]},{inputs:[a,{...b,preview:'mismatch' as const}]},
    {inputs:[a,{...b,fresh:undefined,previous:b.fresh}]}]) {
    assert.doesNotMatch(guide({inputs:[a,b],...patch}),/本机对比|建议先试/)
  }
})

test('首屏能直接验收、看页面效果和预览文件，不会自动采用或把一版的结果用到另一版', () => {
  const actions = {check:unused,previewChange:unused,hasBoard:true}
  const inputs = [{slot:'A',hash},{slot:'B',hash}]
  assert.match(guide({...actions,slot:'',inputs,verified:false}),/href="#result-preview".*验收两版/)
  const chosen = guide({...actions,slot:'B',inputs,verified:false})
  assert.match(chosen, /方案 B · .*aria-describedby="review-scope".*验收方案 B/)
  assert.equal(chosen.match(/验收方案 B/g)?.length,1)
  assert.match(guide({...actions,verified:false,disabled:true}),/disabled="".*一键验收/)
  assert.match(guide(actions), /预览采用改动/)
  assert.match(guide({...actions,previewing:true,disabled:true}), /disabled="".*正在核对文件/)
  assert.match(guide({...actions,deleted:true}),/核对删除清单/)
  for (const extra of [{verified:false},{failed:true},{checking:true},{canCheck:false},{operationError:true}]) {
    assert.doesNotMatch(guide({...actions,...extra}), /预览采用改动|核对删除清单|确认修改原项目|可以考虑用这版/)
  }
})

test('采用后可以反馈问题和查看撤销范围，中断、操作错误或已撤销时不再给写入入口', () => {
  const actions = {previewChange:unused,prepare:unused,refresh:unused,check:unused}
  assert.match(guide({...actions,state:'merged'}),/反馈新问题.*查看撤销范围.*可能无法直接撤销/)
  assert.match(guide({...actions,state:'merged',previewing:true,disabled:true}),/正在核对文件/)
  assert.match(guide({...actions,state:'merged',repair:true}),/准备修复.*查看撤销范围/)
  for (const props of [{state:'interrupted' as const},{operationError:true}]) {
    const html = guide({...actions,...props})
    assert.match(html,/重新核对记录/)
    assert.doesNotMatch(html,/只改了副本|查看撤销范围|预览采用改动|反馈新问题/)
  }
  const rolled = guide({...actions,state:'rolled_back'})
  assert.match(rolled,/当时已恢复采用前的文件.*之后的改动/)
  assert.doesNotMatch(rolled,/恢复到原版|<button|href="#result-review"/)
})

test('结果卡用文件类型解释改动，列出实际操作，历史状态下不混入当前副本', () => {
  const changeFor = (slot:string) => createElement(ChangeLine,{key:slot,changes:{files,summary:'下一步我会改筛选'}})
  const props = {changeFor,current:local,hash}
  const html = guide(props)
  assert.match(html,/修改结果.*这次只改了副本.*改了什么.*改动涉及网页和程序代码.*1 个文件标为删除.*试过什么.*统计任务通过/)
  assert.doesNotMatch(html,/下一步我会|助手说明/)
  assert.doesNotMatch(guide({...props,hash:'other',verified:false}),/统计任务通过/)
  assert.match(guide({...props,state:'merged'}),/已用到原项目.*改了什么.*试过什么/)
  for (const state of ['rolled_back','interrupted'] as const) {
    assert.doesNotMatch(guide({...props,state}),/只改了副本|改了什么|试过什么|统计任务通过/)
  }
})

test('选中 A 后仍可对照两版，网页结果错位时不要暗示文件检查失败', () => {
  const inputs:Props['inputs'] = [{slot:'A',hash,previous:local},{slot:'B',hash,previous:{...broken,slot:'B'},preview:'issue'}]
  const changeFor = (slot:string) => '内容' + slot
  const html = guide({inputs,changeFor,choose:unused,verified:false,current:local,hash})
  assert.match(html,/方案 A.*正在查看.*内容A.*统计任务通过.*查看方案 B.*内容B.*统计任务没通过.*网页操作需要再试/)
  assert.equal(html.split('内容A').length,2)
  const mismatch = guide({slot:'',inputs:inputs.map(item=>({...item,preview:'mismatch'}))})
  assert.match(mismatch,/网页检查和当前版本对不上/)
  assert.doesNotMatch(mismatch,/自动检查发现了问题|建议先试方案/)
})

test('验收两版时只标明当前正在检查的方案，另一版准确显示等待、完成或出错', () => {
  const a = {slot:'A',hash,inventory}
  const b = {slot:'B',hash,inventory}
  const show = (inputs:Props['inputs']) => guide({inputs,slot:'B',checking:true,disabled:true,check:unused,choose:unused})
  const first = show([{...a,checking:true},{...b,waiting:true,previous:{...local,slot:'B'}}])
  assert.match(first,/正在验收方案 A.*方案 A.*正在核对这版文件.*方案 B.*等待验收/)
  assert.doesNotMatch(first,/方案 B · 正在|1 项通过|本机对比|建议先试|可以考虑用/)
  const second = show([{...a,fresh:local},{...b,checking:true}])
  assert.match(second,/正在验收方案 B.*方案 A · 本次验收.*统计任务通过.*方案 B.*正在核对这版文件/)
  const failed = show([{...a,error:'中断',previous:local},{...b,checking:true}])
  assert.match(failed,/方案 A.*这版验收没完成.*方案 B.*正在核对这版文件/)
  assert.doesNotMatch(failed,/统计任务通过|建议先试/)
  const single = show([{...a,previous:local},{...b,checking:true}])
  assert.match(single,/方案 A · 本机自动检查.*统计任务通过.*方案 B.*正在核对这版文件/)
  for (const html of [first,second,failed,single]) {
    assert.equal(html.match(/正在核对这版文件/g)?.length,1)
    assert.doesNotMatch(html,/建议先试|预览采用改动|准备修复/)
  }
})

test('网页操作未核实时，即使文件验收通过也不建议采用或凭空创建修复建议', () => {
  for (const preview of ['issue','mismatch'] as const) {
    const verdict = resultVerdict({...facts,preview})
    assert.equal(verdict.tone,'warn')
    assert.deepEqual(verdict.repair,[])
    const html = guide({verdict,hash,current:local})
    assert.match(html,/网页.*统计任务通过/)
    assert.doesNotMatch(html,/可以考虑用这版|准备修复/)
  }
})

test('回来时只为有反馈的版本提供入口，不会自动选择，也不把试用问题说成检查失败',()=>{
  const inputs:Props['inputs']=[{slot:'A',hash},{slot:'B',hash,trial:'issue'}]
  const props = {inputs,slot:'',onFeedback:unused}
  const html=guide(props)
  assert.match(html,/试用方案 B 时发现了问题.*查看 B 的反馈/)
  assert.doesNotMatch(html,/查看 A 的反馈|自动检查发现了问题|可以考虑用这版/)
  assert.match(guide({...props,inputs:[{slot:'A',hash,trial:'ok'},inputs[1]]}),/查看 A 的反馈.*查看 B 的反馈/)
  for (const patch of [{checking:true},{slot:'B'},{state:'merged' as const},{state:'rolled_back' as const}]) {
    assert.doesNotMatch(guide({...props,...patch}),/查看 B 的反馈/)
  }
})

test('自动检查带时间和覆盖范围，手动验收才显示本次验收，检查变化时及时隐藏旧结论', () => {
  const auto = {current:local,hash,verified:false,check:unused,priorReports:[{...broken,snapshotHash:'first'}]}
  const html = guide(auto)
  assert.match(html,/已做过自动检查.*一键验收.*本机自动检查.*dateTime="2026.*1 项通过.*试过部分功能.*上次没通过的 1 项/)
  assert.doesNotMatch(html,/可以考虑用这版|本次验收/)
  assert.match(guide({...auto,verified:true}),/本次验收.*1 项通过/)
  for (const update of [{hash:'old'},{slot:'B'},{checking:true},{failed:true},
    {state:'rolled_back' as const},{state:'interrupted' as const}]) {
    assert.doesNotMatch(guide({...auto,...update}),/inspection-line|1 项通过|上次没通过/)
  }
})

test('有明确失败才显示准备修复，撤销、验收出错、正在重新检查时不显示旧修复入口', () => {
  const brokenView = {current:broken,hash,verified:false,verdict:resultVerdict({...facts,local:broken}),repair:true,prepare:unused}
  assert.match(guide(brokenView),/统计任务.*没通过.*准备修复/)
  for (const update of [{checking:true},{failed:true},{state:'rolled_back' as const},{state:'interrupted' as const},{repair:false}]) {
    assert.doesNotMatch(guide({...brokenView,...update}),/准备修复/)
  }
})

test('首屏把具体表现和建议放在相应版本旁，失败优先，旧记录不能补位', () => {
  const skip = {...local.checks[0],status:'skip' as const,detail:'未能运行示例。'}
  const fail = {...broken.checks[0],detail:'空行也算作待办事项。',fix:'统计时忽略空行。'}
  const report = {...local,checks:[skip,fail,{...fail,detail:'另一份文件也有问题。'}]}
  const props = {current:report,hash,verdict:resultVerdict({...facts,local:report}),repair:true,prepare:unused,choose:unused}
  const html = guide(props)
  assert.match(html,/效果如何.*发现的问题.*空行也算作待办事项。.*建议.*统计时忽略空行。.*查看全部检查/)
  assert.doesNotMatch(html,/未能运行示例。|另一份文件也有问题。|list\.ts|预览采用改动/)
  for (const update of [{checking:true},{failed:true},{operationError:true},{state:'rolled_back' as const},{hash:'old'}]) {
    assert.doesNotMatch(guide({...props,...update}),/空行也算作待办事项。|统计时忽略空行。/)
  }
  const b = {slot:'B',hash,previous:{...report,slot:'B'}}
  const compare = (lane:Props['inputs'][number])=>guide({slot:'',inputs:[{slot:'A',hash,previous:local},lane],choose:unused})
  assert.match(compare(b),/方案 A · 本机自动检查.*方案 B · 本机自动检查.*空行也算作待办事项。.*查看 B 的问题/)
  for (const patch of [{error:'读取失败'},{checking:true},{fresh:{...local,slot:'B'}},{hash:'other'}]) {
    assert.doesNotMatch(compare({...b,...patch}),/空行也算作待办事项。/)
  }
})

test('没测到时给出具体缺口，验收请求出错时说明原因，不沿用上次诊断',()=>{
  const report = {...local,checks:[{...local.checks[0],status:'skip' as const,detail:'浏览器缺少示例数据。',fix:'过期建议'}]}
  const props = {current:report,hash,verdict:resultVerdict({...facts,local:report}),choose:unused}
  const skip = guide(props)
  assert.match(skip,/还要核实「统计任务」.*浏览器缺少示例数据。/)
  assert.doesNotMatch(skip,/发现的问题|过期建议|准备修复/)
  const uncertain = {...local,checks:[{...local.checks[0],unverified:true,detail:'这项肯定正常。'}]}
  const unverified = guide({...props,current:uncertain,verdict:resultVerdict({...facts,local:uncertain})})
  assert.match(unverified,/还要核实「统计任务」.*这项结果还没核实/)
  assert.doesNotMatch(unverified,/这项肯定正常|统计任务通过|建议先修/)
  const failed = guide({...props,failed:true,checkError:'无法读取 <A>。',check:unused,verified:false})
  assert.match(failed,/没能完成验收.*无法读取 &lt;A&gt;。.*重新验收/)
  assert.doesNotMatch(failed,/浏览器缺少示例数据|统计任务没通过|先别用这版|可以考虑用/)
})

test('已选方案采用试用问题对应的操作，未选时按对比建议优先查看网页',()=>{
  const inputs:Props['inputs'] = [{slot:'A',hash,preview:'issue',trial:'issue'},{slot:'B',hash}]
  const props = {inputs,trialIssue:true,previewIssue:true,hasBoard:true,onFeedback:unused,
    verdict:resultVerdict({...facts,trialIssue:true,preview:'issue'})}
  assert.match(guide(props),/你在试用时发现了问题.*查看试用反馈/)
  assert.doesNotMatch(guide(props),/href="#result-preview" data-main="true"/)
  assert.match(guide({...props,slot:''}),/网页操作需要再试.*href="#result-preview" data-main="true"/)
})

test('本机检查通过时仍点出同版补测的失败范围，过期结果不能作为诊断',()=>{
  const inventory = {status:'missing' as const,missingCount:1,samples:[]}
  const python = {status:'done' as const,snapshotHash:hash,extra:1,report:{total:12,failed:2,skipped:1,files:1,checkedAt}}
  const page = {status:'done' as const,snapshotHash:hash,report:{progress:'pass' as const,staleList:'fail' as const,checkedAt}}
  const props = {current:local,hash,repair:true,prepare:unused,verdict:resultVerdict({...facts,inventory,python,page})}
  assert.match(guide(props),/统计任务通过.*项目补测.*12 项中有 2 项没通过.*1 项跳过.*旧列表晚到/)
  assert.doesNotMatch(guide({...props,checking:true}),/12 项中有 2 项没通过|旧列表晚到/)
  const stale = resultVerdict({...facts,inventory,python:{...python,extra:2},page:{...page,snapshotHash:'old'}})
  assert.doesNotMatch(guide({...props,repair:false,verdict:stale}),/12 项中有 2 项没通过|旧列表晚到/)
})

test('A 的自动检查报错时直达 A 的问题，B 不受影响，过期或已重验的错误不再显示', () => {
  const a = {slot:'A',hash,inventory,previous:broken}
  const b = {slot:'B',hash,inventory,previous:{...local,slot:'B'}}
  const pair = {slot:'',verified:false,choose:unused}
  const html = guide({...pair,inputs:[a,b]})
  assert.match(html,/自动检查发现了问题.*方案 A · 本机自动检查.*查看 A 的问题 · 统计任务.*方案 B · 本机自动检查.*1 项通过/)
  assert.doesNotMatch(html,/查看 B 的问题|建议先试/)
  for (const update of [{fresh:local},{hash:'old'},{error:'失败'},{checking:true}]) {
    assert.doesNotMatch(guide({...pair,inputs:[{...a,...update},b]}),/查看 A 的问题|自动检查发现了问题/)
  }
})

test('请求失败时卡片显示该版原因，有报告的失败项直达问题，不能用旧报告或另一版代替', () => {
  const a = {slot:'A',hash,inventory,previous:local}
  const b = {slot:'B',hash,inventory,fresh:{...local,slot:'B'}}
  const pair = {slot:'',verified:false,choose:unused,check:unused}
  const error = guide({...pair,inputs:[{...a,error:'未找到 <A> 的副本'},b]})
  assert.match(error,/方案 A.*这版验收没完成.*未找到 &lt;A&gt; 的副本.*方案 B · 本次验收.*查看 B 的验收详情/)
  assert.doesNotMatch(error,/查看 A 的验收详情|查看 A 的问题|本机自动检查|预览采用改动/)
  const reason = '未找到 A 的副本'
  const selected = guide({...pair,slot:'A',failed:true,checkError:reason,inputs:[{...a,error:reason},b]})
  assert.equal(selected.split(reason).length,2)
  assert.doesNotMatch(selected,/请查看下方的失败原因|查看 A 的问题/)
  const failed = guide({...pair,inputs:[{...a,fresh:broken},b]})
  assert.match(failed,/查看 A 的问题 · 统计任务.*查看 B 的验收详情/)
  assert.doesNotMatch(failed,/查看 A 的验收详情|href="#result-review"/)
  for (const patch of [{},{fresh:b.fresh},{fresh:local,hash:'旧版'},{fresh:local,checking:true},{fresh:local,waiting:true}]) {
    assert.doesNotMatch(guide({...pair,inputs:[{...a,...patch},b]}),/查看 A 的验收详情/)
  }
})
