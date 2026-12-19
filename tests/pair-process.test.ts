import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {PairRound, PairRun} from '../shared/pair.ts'
import {checkVersion} from '../shared/local-checks.ts'
import {loadComponent} from './render-component.ts'

const {PairPanel,PairProgress} = await loadComponent<typeof import('../web/pair.tsx')>('web/pair.tsx')
const agent = {agentId:'codex', model:null, reasoningEffort:null}
const first:PairRound = {
  summary:'修改了清单页面', snapshotHash:'first',
  files:[{path:'list.html',status:'modified',patch:''},{path:'old.css',status:'deleted',patch:''}],
  review:{verdict:'changes', summary:'请修复筛选。', findings:[
    {file:'list.html',problem:'切换 <筛选> 后列表为空。',fix:'重新加载数据。'},
    {file:'list.html',problem:'清空后页码没有恢复。',fix:'重置页码。'},
  ]},
}
const latest:PairRound = {summary:'修复了筛选',snapshotHash:'next',
  files:[{path:'list.html',status:'modified',patch:''}],
  review:{verdict:'pass',summary:'没有明显问题。',findings:[]}}

function render(stage:PairRun['stage'],rounds:PairRound[],extra:Partial<PairRun> = {},unavailable = false) {
  const unused = () => assert.fail('显示进度不应发起请求或打开任务')
  return renderToStaticMarkup(createElement(PairPanel,{projectId:'p',taskId:'t',workspace:'',disabled:false,unavailable,
    refresh:unused,openTask:unused,pair:{id:'s',taskId:'t',stage,writer:agent,reviewer:agent,
      startedAt:'2026-12-14T10:00:00Z',rounds,...extra}}))
}

test('只在 A 首轮或修复中断时提供续改，已有完整交付或缺少 B 检查时不再让 A 写入', () => {
  const finishedAt = '2026-12-14T10:01:00Z'
  const ended = {finishedAt}
  const snapshotHash = 'c'.repeat(64)
  const reviewed:PairRound = {...first,snapshotHash,archiveHash:'f'.repeat(64),localReport:{
    version:checkVersion,slot:'A',snapshotHash,checkedAt:finishedAt,
    checks:[{id:'html',file:'list.html',label:'页面格式',status:'pass',detail:'已检查'}]}}
  for (const stage of ['failed','interrupted','cancelled'] as const) {
    assert.match(render(stage,[],ended),/查看未完成的改动/)
    assert.match(render(stage,[],{...ended,mode:'solo',reviewer:null}),/查看未完成的改动/)
    assert.match(render(stage,[reviewed],ended),/首轮检查已完成.*查看未完成的改动/)
    assert.doesNotMatch(render(stage,[],ended,true),/查看未完成的改动/)
    for (const rounds of [[{...reviewed,review:undefined}],[{...reviewed,review:latest.review}],[reviewed,latest]]) {
      assert.doesNotMatch(render(stage,rounds,ended),/查看未完成的改动/)
    }
  }
})

test('A 接着修改可下载旧稿，进度和 B 检查都不承诺额外修复', () => {
  const writerAttempts:PairRun['writerAttempts'] = [{id:'old',writer:agent,reviewer:agent,stage:'failed',
    startedAt:'2026-12-14T09:55:00Z',finishedAt:'2026-12-14T09:59:00Z',error:'private-error',
    snapshotHash:'c'.repeat(64),archiveHash:'a'.repeat(64),fileCount:2}]
  const running = render('writing',[],{writerAttempts})
  assert.match(running,/A 正在接着修改.*本次用时.*之前没完成的修改和备份.*\/pair\/archive\/a{64}.*下载继续修改前的备份/s)
  assert.doesNotMatch(running,/private-error|总用时|查看未完成的改动/)
  const review = render('reviewing',[{...first,review:undefined}],{writerAttempts})
  assert.match(review,/B 检查完就会停下来/)
  assert.doesNotMatch(review,/A 最多再改|交给 A 再改/)
  const verifying = render('reviewing',[{...first,review:undefined}],{writerAttempts,
    activity:{runId:'s',stage:'reviewing',step:'verify',updatedAt:'2026-12-14T10:00:01Z',count:0}})
  assert.match(verifying,/核对文件后就会停下来.*已交回意见/)
  assert.doesNotMatch(verifying,/B 检查完|A 最多再改/)
})

test('仅在最新一轮已保存且缺少 B 意见时能继续检查，断线、旧结果、缺记录不提供入口', () => {
  const snapshotHash = 'd'.repeat(64)
  const ended = {finishedAt:'2026-12-14T10:01:00Z'}
  const saved:PairRound = {...latest,review:undefined,snapshotHash,archiveHash:'e'.repeat(64),
    localReport:{version:checkVersion,slot:'A',snapshotHash,checkedAt:ended.finishedAt,
      checks:[{id:'html',file:'list.html',label:'页面格式',status:'pass',detail:'已检查'}]}}
  for (const stage of ['cancelled','failed','interrupted'] as const) {
    assert.match(render(stage,[saved],ended),/只让 B 继续检查.*接着检查首轮修改/)
    assert.match(render(stage,[first,saved],ended),/接着检查修复版/)
    assert.doesNotMatch(render(stage,[saved],ended,true),/继续检查/)
    for (const rounds of [[],[first],[saved,saved],[{...saved,review:latest.review}],[{...saved,archiveHash:undefined}],
      [{...saved,localReport:undefined}],[{...saved,snapshotHash:'a'.repeat(64)}]]) {
      assert.doesNotMatch(render(stage,rounds,ended),/继续检查/)
    }
  }
  assert.doesNotMatch(render('failed',[saved],{...ended,mode:'solo',reviewer:null}),/继续检查/)
})

test('恢复页面断线时隐藏旧的预览、补存和模型重试，提示先重新读取', () => {
  const finishedAt = '2026-12-14T10:03:00Z'
  const model = {writer:{...agent,model:'denied'},error:"The 'denied' model is not supported when using Codex with a ChatGPT account."}
  const stale = [
    render('failed',[],{finishedAt,...model},true),
    render('cancelled',[first],{finishedAt},true),
    render('interrupted',[],{finishedAt,mode:'solo',reviewer:null},true),
  ]
  const pending = render('interrupted',[first],{finishedAt,savePending:true},true)
  assert.match(pending,/上次读取时.*请保持工作台运行/)
  for (const html of [...stale,pending]) {
    assert.match(html,/暂时无法核对.*重新读取/)
    assert.doesNotMatch(html,/<button|<select|预览修改结果|重试保存结果|确认换模型|继续检查|查看未完成的改动/)
  }
})

test('缺少续跑依据时指向已有的副本信息，不推断草稿保存情况或重复提供操作', () => {
  const unused = () => assert.fail('显示恢复说明不应发起请求')
  for (const mode of [{mode:'solo' as const,reviewer:null},{reviewer:agent}]) {
    const html = renderToStaticMarkup(createElement(PairPanel,{
      projectId:'p',taskId:'t',workspace:'example-copy',disabled:false,refresh:unused,openTask:unused,
      pair:{id:'s',taskId:'t',stage:'failed',writer:agent,startedAt:'2026-12-14T10:00:00Z',rounds:[],...mode},
    }))
    const label = mode.mode ? '查看修改经过和项目副本' : '查看协作经过和项目副本'
    assert.ok(html.includes('展开「' + label + '」'))
    assert.ok(html.includes('<summary>' + label + '</summary>'))
    assert.match(html,/未完成的改动可能只在 A 的副本里.*暂时不能直接继续.*核对 A 的副本.*example-copy/)
    assert.doesNotMatch(html,/已保存 A|文件还在|查看未完成的改动|确认让 A|继续检查/)
  }
})

test('继续检查只显示本次用时和既往失败，不承诺自动修复，不回显原始服务报错', () => {
  const reviewAttempts:PairRun['reviewAttempts'] = [{id:'old',reviewer:agent,stage:'failed',error:'private-error',
    startedAt:'2026-12-14T09:55:00Z',finishedAt:'2026-12-14T09:59:00Z'}]
  for (const step of ['review','verify'] as const) {
    const view = render('reviewing',[{...first,review:undefined}],{reviewAttempts,
      activity:{runId:'s',stage:'reviewing',step,count:0,updatedAt:'2026-12-14T10:00:01Z'}})
    assert.match(view,/本次检查用时.*这次只让 B 检查.*A 的已有改动.*B 继续检查.*本次未重新修改.*之前没完成的检查 · 1 次/)
    assert.doesNotMatch(view,/private-error|总用时|A 最多再改|交给 A 再改|A 动手改|A 修问题/)
  }
  assert.match(render('passed',[latest],{reviewAttempts,finishedAt:'2026-12-14T10:02:00Z'}),/之前没完成的检查/)
})

test('单人进度没有复核和修复步骤，完成后展示快照、检查结果和预览，不声称通过审查', () => {
  const solo = {mode:'solo' as const,reviewer:null}
  const active = render('writing',[],solo)
  assert.match(active,/单人修改进度.*A 正在修改.*停止本次任务.*是否采用由你决定.*单人修改步骤.*本机检查/)
  assert.doesNotMatch(active,/协作|B 检查|B 再检查|交给了 B|修问题/)
  const single:PairRound = {...latest,review:undefined,archiveHash:'a'.repeat(64),exitTimedOut:true,
    localReport:{version:checkVersion,slot:'A',snapshotHash:latest.snapshotHash,checkedAt:'2026-12-14T10:01:00Z',
      checks:[{id:'html',file:'list.html',label:'页面格式',status:'fail',detail:'缺少标题'}]}}
  const ended = {...solo,finishedAt:'2026-12-14T10:01:00Z'}
  const result = render('written',[single],ended)
  assert.match(result,/单人修改已完成.*没有第二位助手复核.*页面格式.*没通过.*预览修改结果.*id="result-review"/)
  assert.doesNotMatch(result,/交给了 B|B 已检查|B 没发现|看看 B 怎么说|B 还有疑问|B · codex/)
  assert.match(result,/\/pair\/archive\//)
  assert.doesNotMatch(render('written',[latest],ended),/id="result-review"/)
  assert.doesNotMatch(render('written',[{...single,snapshotHash:'other'}],ended),/id="result-review"/)
})

test('单人修改的重试、断线和中断记录不暗示有另一位助手', () => {
  const solo = {mode:'solo' as const,reviewer:null}
  const prior = {id:'old',writer:agent,reviewer:null,error:'private-error',
    startedAt:'2026-12-14T09:55:00Z',finishedAt:'2026-12-14T09:59:00Z'}
  const retry = render('writing',[],{...solo,rejectedAttempts:[prior]})
  const offline = render('writing',[],solo,true)
  const stopped = render('interrupted',[],{...solo,finishedAt:'2026-12-14T10:10:00Z',
    error:'上次工作台关闭时协作尚未结束。已保留工作目录，不会自动再次调用模型。'})
  assert.match(retry,/之前没能启动的记录/)
  assert.match(offline,/暂时无法更新单人修改进度/)
  assert.match(stopped,/单人修改中断.*修改尚未结束。已保留工作目录/)
  for (const view of [retry,offline,stopped]) assert.doesNotMatch(view,/协作|助手 B|B 未启动|private-error/)
})

test('区分同步和助手进展，丢弃其他轮的活动，断线、换任务或停止后收起同步', () => {
  const syncedAt = Date.parse('2026-12-14T10:05:00Z')
  const activity:NonNullable<PairRun['activity']> = {runId:'s',stage:'writing',step:'writer',count:1,
    action:'运行测试',updatedAt:'2026-12-14T10:02:00Z'}
  const pair:PairRun = {id:'s',taskId:'t',stage:'writing',writer:agent,reviewer:agent,
    startedAt:'2026-12-14T10:00:00Z',rounds:[],activity}
  const unused = () => assert.fail('显示进度不应发起请求')
  const props = {projectId:'p',taskId:'t',workspace:'',disabled:false,syncedAt,refresh:unused,openTask:unused,pair}
  const view = (change:Partial<Parameters<typeof PairPanel>[0]> = {}) =>
    renderToStaticMarkup(createElement(PairPanel,{...props,...change}))
  for (const current of [pair,{...pair,mode:'solo' as const,reviewer:null}]) {
    const html = view({pair:current})
    assert.match(html,/最近同步.*dateTime="2026-12-14T10:05:00.000Z".*3 分钟没收到新进展.*aria-current="step".*最近尝试运行测试/)
    assert.equal(html.match(/class="progress-current"/g)?.length,1)
  }
  const stale = view({pair:{...pair,activity:{...activity,runId:'old'}}})
  assert.match(stale,/最近同步/)
  assert.doesNotMatch(stale,/分钟没收到新进展|最近尝试/)
  const requesting = renderToStaticMarkup(createElement(PairProgress,{...props,stopping:true,busy:true,cancel:unused,onBusy:unused}))
  assert.match(requesting,/正在请求停止.*disabled="">正在停止….*正在等工作台确认/)
  for (const html of [requesting,view({unavailable:true}),view({taskId:'other'}),
    view({pair:{...pair,stage:'cancelling'}}),view({pair:{...pair,stage:'cancelled'}})]) {
    assert.doesNotMatch(html,/最近同步|分钟没收到新进展|最近尝试|暂时不用操作|交给 B|aria-current="step"/)
  }
})

test('真实活动按版本和阶段显示，等待、命令、助手回复和本机检查分得清', () => {
  const activity:NonNullable<PairRun['activity']> = {runId:'s',stage:'writing',step:'writer',count:0,updatedAt:'2026-12-14T10:00:10Z'}
  const view = (update:Partial<typeof activity>) => render('writing',[],{activity:{...activity,...update}})
  assert.match(view({}),/正在等 A 发来第一条进展.*更新于/)
  const progress = view({count:3,action:'运行测试'})
  assert.match(progress,/最近尝试运行测试.*已记录 3 次操作.*更新于/)
  assert.doesNotMatch(progress,/测试通过|测试失败|改动了 \d+ 个文件|预计|%/)
  assert.match(view({count:2,action:'private-note'}),/已记录 2 次操作/)
  assert.doesNotMatch(view({count:2,action:'private-note'}),/private-note/)
  assert.match(view({count:2,replied:true}),/已收到助手的说明.*已记录 2 次操作/)
  assert.match(view({step:'baseline'}),/正在核对上一版的问题.*等上版检查完/)
  const local = view({step:'local'})
  assert.match(local,/工作台正在检查 A 的副本.*已结束修改.*等本机检查.*正在核对副本里的文件/)
  assert.doesNotMatch(local,/A 正在修改|修改中|已交给 B|已通过/)
  const solo = render('writing',[],{mode:'solo',reviewer:null,activity:{...activity,step:'local'}})
  assert.match(solo,/本机检查结束后/)
  assert.doesNotMatch(solo,/助手 B|交给 B|复查中/)
  for (const patch of [{runId:'other'},{stage:'repairing' as const},{step:'verify' as const},{count:-1},
    {updatedAt:'invalid'},{updatedAt:'2026-12-14T09:59:59Z'}]) {
    assert.doesNotMatch(view({action:'阅读文件',count:1,...patch}),/最近尝试|更新于|操作记录/)
  }
  assert.doesNotMatch(render('cancelling',[],{activity}),/更新于|正在等 A/)
  assert.doesNotMatch(render('failed',[],{activity}),/更新于|正在等 A/)
})

test('B 收到文件、已交回意见是两个阶段。复查时不把首轮的说明配给新版', () => {
  const activity:NonNullable<PairRun['activity']> = {runId:'s',stage:'reviewing',step:'review',count:0,updatedAt:'2026-12-14T10:01:00Z'}
  const round = {...first,review:undefined}
  assert.match(render('reviewing',[round],{activity}),/B 正在检查.*正在等 B 给出检查意见.*开始于/)
  assert.doesNotMatch(render('reviewing',[round],{activity}),/更新于/)
  const verifying = render('reviewing',[round],{activity:{...activity,step:'verify'}})
  assert.match(verifying,/正在核对 B 检查过的文件.*已交回意见.*正在核对文件有没有变/)
  assert.doesNotMatch(verifying,/B 正在检查|正在等 B|B 没发现/)
  const local = render('repairing',[first],{activity:{...activity,stage:'repairing',step:'local'}})
  assert.match(local,/工作台正在检查修复版.*有新改动才会交给 B 复查.*文件没变就保留首轮意见.*已结束修改.*等本机检查.*首轮.*B 提出 2 个问题/)
  assert.doesNotMatch(local,/修改了清单页面|已交给 B/)
})

test('第一轮只列修改和检查，真正开始修复后才增加步骤', () => {
  const writing = render('writing',[])
  assert.match(writing,/A 正在修改.*停止协作.*aria-current="step">A 动手改.*B 检查/)
  assert.doesNotMatch(writing,/A 修问题|B 再检查|预览修改结果/)
  const checking = render('reviewing',[{...first,review:undefined}])
  assert.match(checking,/B 正在检查.*2 个文件有改动.*aria-current="step">B 检查/)
  assert.doesNotMatch(checking,/A 修问题|B 再检查|预览修改结果/)
  const repairing = render('repairing',[first])
  assert.match(repairing,/最后一轮.*aria-current="step">A 修问题.*B 再检查/)
  assert.match(render('rechecking',[first,{...latest,review:undefined}]),/aria-current="step">B 再检查/)
})

test('交接按本轮实际阶段显示，B 复查不提前认定已经修好，本机问题不冒充 B 的意见', () => {
  const activity:NonNullable<PairRun['activity']> = {runId:'s',stage:'writing',step:'local',count:0,updatedAt:'2026-12-14T10:01:00Z'}
  const local = render('writing',[],{activity})
  assert.match(local,/A 动手改.*修改已结束.*aria-current="step">本机检查.*B 检查.*核对版本/)
  assert.equal(local.match(/aria-current="step"/g)?.length,1)
  const modified = {...latest,review:undefined,localReport:{version:checkVersion,slot:'A',snapshotHash:latest.snapshotHash,
    checkedAt:activity.updatedAt,checks:[{label:'页面结构',id:'html',file:'list.html',status:'fail' as const,detail:'private-test'}]}}
  const review = render('rechecking',[first,modified],{activity:{...activity,stage:'rechecking',step:'review'}})
  assert.match(review,/B 正在复查修改后的版本.*本轮修复步骤.*1 项没通过.*页面结构.*aria-current="step">B 再检查/)
  assert.doesNotMatch(review,/修好的版本|已经修好|private-test|首轮发现/)
  const mismatch = render('reviewing',[{...modified,snapshotHash:'other'}])
  assert.match(mismatch, /没有检查记录/)
  assert.doesNotMatch(mismatch, /页面结构/)
  const check = modified.localReport.checks[0]
  const change = (label:string) => render('reviewing',[{...modified,localReport:{...modified.localReport,
    checks:[{...check,label,status:'pass',unverified:true}]}}])
  assert.match(change('组合筛选'),/有些内容没测到.*组合筛选/)
  assert.doesNotMatch(change('private-file.html'),/private-file|private-test/)
  const issue = render('repairing',[{...modified,review:latest.review}])
  assert.match(issue,/本机没通过 · 页面结构.*首轮发现的问题.*B 没发现明显问题/)
  assert.doesNotMatch(issue,/B 发现的问题|private-test/)
  const verify = render('rechecking',[first,modified],{activity:{...activity,stage:'rechecking',step:'verify'}})
  assert.match(verify,/已收到意见.*aria-current="step">核对版本/)
  assert.doesNotMatch(verify,/检查通过|已经修好/)
})

test('分工卡显示真实配置和交接，单人不出现第二个工位，未保存时不推断文件数量', () => {
  const team = {writer:{...agent,model:'alpha',reasoningEffort:'low'},reviewer:{...agent,model:'beta'}}
  const writing = render('writing',[],team)
  assert.match(writing,/总用时.*暂时不用操作.*助手 A.*修改代码.*修改中.*alpha.*思考 · 低.*助手 B.*检查代码.*等 A 改完.*beta/s)
  assert.doesNotMatch(writing,/改动了 \d+ 个文件|已检查|%|预计/)
  const reviewing = render('reviewing',[{...first,review:undefined}],team)
  assert.match(reviewing,/助手 A.*已交给 B.*修改了清单页面.*助手 B.*检查中.*beta/s)
  assert.doesNotMatch(reviewing,/已通过|清空后页码/)
  const solo = render('writing',[],{mode:'solo',writer:team.writer,reviewer:null})
  assert.match(solo,/本机检查.*助手 A.*alpha/s)
  assert.doesNotMatch(solo,/助手 B|检查代码|等 A 改完/)
})

test('修复时展示首轮问题来源，再检查时只引用新一轮的本机报告', () => {
  const report = {version:checkVersion,slot:'A',snapshotHash:'first',checkedAt:'2026-12-14T10:01:00Z',
    checks:[{id:'html',file:'list.html',label:'页面格式',status:'fail' as const,detail:'不要直接显示检查日志'}]}
  const before = {...first,localReport:report}
  const repair = render('repairing',[before])
  assert.match(repair,/为什么要再改一次.*修复中.*等 A 修好.*首轮.*B 提出 2 个问题.*本机有 1 项没通过/s)
  assert.match(repair,/为什么要再改一次.*切换 &lt;筛选&gt; 后列表为空。.*页面格式/s)
  assert.doesNotMatch(repair,/切换 <筛选>/)
  assert.doesNotMatch(repair,/不要直接显示检查日志|检查全部通过/)
  const later = render('rechecking',[before,{...latest,review:undefined,localReport:report}])
  assert.match(later,/等你决定.*修复版已交给 B.*修复了筛选.*复查中/s)
  assert.doesNotMatch(later,/本机有 1 项没通过|页面格式|B 提出 2 个问题|为什么要再改一次/)
  const local = render('repairing',[{...before,review:latest.review}])
  assert.match(local,/本机有 1 项没通过/)
  assert.doesNotMatch(local,/B 提出 \d+ 个问题/)
})

test('读取失败、操作暂时不可用、真正的停止请求有不同的状态', () => {
  const unused = () => assert.fail('只读进度不应提交请求')
  const view = (unavailable:boolean,taskId='t')=>renderToStaticMarkup(createElement(PairPanel,{
    projectId:'p',taskId,workspace:'',disabled:true,unavailable,refresh:unused,openTask:unused,
    pair:{id:'s',taskId:'t',writer:{...agent,model:'stale-model'},reviewer:agent,stage:'reviewing',
      startedAt:'2026-12-14T10:00:00Z',rounds:[first]},
  }))
  const stale = view(true)
  assert.match(stale,/暂时无法更新协作进度.*自动更新/s)
  assert.doesNotMatch(stale,/B 正在检查|正在停止|总用时|stale-model|修改了清单页面|暂时不用操作/)
  assert.doesNotMatch(view(false,'other'),/stale-model|修改了清单页面|B 正在检查|总用时/)
  assert.match(view(false),/B 正在检查.*disabled="">停止协作/s)
  assert.doesNotMatch(view(false),/正在停止/)
  assert.doesNotMatch(render('cancelling',[first]),/修改中|复查中|等 A 改完|暂时不用操作/)
})

test('协作结束后总用时固定，能回顾保存的轮次，失败不编造是谁出了错', () => {
  const ended = {finishedAt:'2026-12-14T10:02:15Z'}
  const done = render('passed',[first,latest],ended)
  assert.match(done,/总用时 2 分 15 秒.*下一步.*查看协作经过.*首轮.*B 提出 2 个问题.*修复版.*B 没发现明显问题/s)
  assert.doesNotMatch(done,/暂时不用操作|全部通过|正在修改|正在检查/)
  const failed = render('failed',[{...first,review:undefined}],ended)
  assert.match(failed,/保留了 1 轮修改记录.*没有保存检查意见/s)
  assert.doesNotMatch(failed,/B 检查失败|A 修改失败|等你采用/)
})

test('最后一轮的结果优先，首轮问题保留在历史中，删除文件会提醒', () => {
  const issue = render('attention',[first],{finishedAt:'2026-12-14T10:03:00Z'})
  assert.match(issue,/改动 2 个文件.*删除 1 个.*B 发现 2 个问题.*切换 &lt;筛选&gt; 后列表为空。.*查看 B 的完整意见.*预览修改结果/s)
  assert.doesNotMatch(issue,/切换 <筛选>|全部通过|建议先点「接着改」/)
  const fixed = render('passed',[first,latest],{finishedAt:'2026-12-14T10:06:00Z'})
  assert.match(fixed,/助手说明.*修复了筛选.*复查版改动 1 个文件/)
  assert.doesNotMatch(fixed.split('预览修改结果')[0],/修改了清单页面|删除 1 个/)
  assert.match(fixed,/改动 1 个文件.*没发现明显问题.*预览修改结果.*首轮修改/s)
  assert.doesNotMatch(fixed,/B 发现 2 个问题|删除 1 个|全部通过/)
})

test('B 仍有疑问、B 没看出问题但本机发现问题时，给出不同的提醒', () => {
  const unsure = render('attention',[{...latest,review:{verdict:'uncertain',summary:'还不确定能否保存。',findings:[]}}])
  assert.match(unsure,/B 还有疑问.*还不确定能否保存。/s)
  const flagged:PairRound = {...latest,localReport:{version:checkVersion,slot:'A',snapshotHash:'next',
    checkedAt:'2026-12-14T10:06:00Z',checks:[{id:'jobs-search',file:'list.html',label:'清单搜索',status:'fail',detail:'无法输入'}]}}
  assert.match(render('attention',[flagged]),/本机检查.*清单搜索.*没通过/s)
  assert.doesNotMatch(render('attention',[{...flagged,snapshotHash:'other'}]),/清单搜索/)
})

test('停止或失败时区分有没有保存过记录，不把未检查的改动当成可采用的结果', () => {
  const failed = render('failed',[],{error:'服务不可用'})
  assert.match(failed,/服务不可用.*还没有保存下来的修改记录/s)
  assert.doesNotMatch(failed,/已改过的文件|预览修改结果|id="result-review"/)
  assert.match(render('cancelled',[first]),/已停止.*保留了 1 轮修改记录/s)
  assert.match(render('cancelling',[]),/disabled="">正在停止…/)
})

test('B 检查时把 A 自述的失败和本机检查分开，改动说明与本机短名各出现一次', () => {
  const round:PairRound = {...first,review:undefined,summary:'修改了清单页面\n测试失败：分页切换',
    localReport:{version:checkVersion,slot:'A',snapshotHash:first.snapshotHash,checkedAt:'2026-12-14T10:01:00Z',
      checks:[{id:'jobs-page',file:'list.html',label:'分页切换',status:'fail',detail:'不能直接显示检查日志'}]}}
  const html = render('reviewing',[round])
  assert.match(html,/本机检查.*1 项没通过.*分页切换.*助手 A.*修改了清单页面.*A 提到有检查没通过.*「首轮修改」.*助手 B/s)
  for (const text of ['修改了清单页面','分页切换','A 提到有检查没通过']) assert.equal(html.split(text).length,2)
  assert.doesNotMatch(html,/不能直接显示检查日志|B 已确认|B 会验证/)
  const mismatch = render('reviewing',[{...round,snapshotHash:'other'}])
  assert.match(mismatch,/没有检查记录.*A 提到有检查没通过/s)
  assert.doesNotMatch(mismatch,/本机检查.*1 项没通过|分页切换/s)
})

test('B 复查时只有失败说明也提示，原文、零失败和首轮提醒不会混进新版', () => {
  const before = {...first,summary:'测试失败：首轮旧问题'}
  const view = (summary:string) => render('rechecking',[before,{...latest,review:undefined,summary}])
  const flagged = view('检查未通过：token=private-value')
  assert.match(flagged,/助手 A.*A 提到有检查没通过.*「修复记录」.*助手 B/s)
  assert.doesNotMatch(flagged,/private-value|token|首轮旧问题|「首轮修改」|助手说明|B 已确认/)
  for (const html of [view('未通过：0 项'),view('修复了筛选'),render('rechecking',[before]),render('repairing',[before])]) {
    assert.doesNotMatch(html,/A 提到有检查没通过|首轮旧问题/)
  }
})
