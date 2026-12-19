import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {HistoryItem} from '../web/task-history.ts'
import type {WebIteration, WebVersions} from '../shared/web-versions.ts'
import {historyNextStep,taskStatus} from '../web/task-history.ts'
import {historyGroup,selectHistory} from '../web/project-history.ts'
import {loadComponent} from './render-component.ts'

function task(id:string, overrides:Partial<HistoryItem> = {}):HistoryItem {
  return {id,title:id,goal:'普通需求',createdAt:'2026-12-14T00:00:00Z',status:'ready',...overrides}
}

test('检查副本时先禁用会话，失效时可重查，可用时显示本版的改动', async () => {
  const {WorkspaceCard} = await loadComponent<typeof import('../web/task-detail.tsx')>('web/task-detail.tsx')
  const item = {slot:'B' as const,path:'D:/demo/B',branch:'demo/B',sessionId:null}
  const unused = () => assert.fail('展示副本不应打开会话')
  const show = (check?:Parameters<typeof WorkspaceCard>[0]['check']) =>
    renderToStaticMarkup(createElement(WorkspaceCard,{item,check,refresh:unused,ask:unused,busy:false,error:''}))
  assert.match(show(),/正在检查.*disabled=""[^>]*>重新检查.*disabled=""[^>]*>问问 AI/)
  const absent = show({error:'任务工作区不存在或已移动。'})
  assert.match(absent,/暂时无法使用.*不存在或已移动.*class="secondary">重新检查.*disabled=""[^>]*>问问 AI/)
  assert.doesNotMatch(absent,/这份副本没有改动|当前提交/)
  const ok = show({head:'a'.repeat(40),changedFiles:['任务.txt']})
  assert.match(ok,/项目副本 B.*可用.*当前提交.*刷新改动.*问问 AI.*任务.txt/)
  assert.doesNotMatch(ok,/disabled|暂时无法使用/)
})

test('进行中的检查优先于上次结果，等待确认、受阻和异常中断才归入待处理', () => {
  const data:Partial<HistoryItem>[] = [
    {status:'preparing'}, {pairStage:'reviewing'}, {automatic:{stage:'implementing'}},
    {manualStage:'verify',pairStage:'failed'}, {manualStage:'improve',automatic:{stage:'attention'}},
    {status:'awaiting_approval'}, {status:'blocked'}, {status:'interrupted'}, {automatic:{stage:'attention'}},
    {pairStage:'attention'}, {pairStage:'failed'}, {pairStage:'interrupted'},
    {}, {automatic:{stage:'complete'}}, {automatic:{stage:'cancelled'}}, {pairStage:'cancelled'},
    {pairStage:'passed'}, {pairStage:'written'},
  ]
  const tasks = data.map((row,i)=>task(String(i),row))
  const expected = [...Array(5).fill('running'), ...Array(7).fill('attention'),
    'other','decision','other','other','decision','decision']
  assert.deepEqual(tasks.map(historyGroup),expected)
  const attention = selectHistory(tasks,'attention','',false)
  assert.deepEqual(attention.counts,{all:18,running:5,attention:7,decision:3,applied:0,other:3})
  assert.deepEqual(attention.visible.map(item => item.id),['5','6','7','8','9','10','11'])
  assert.equal(attention.more,0)
})

test('手动选定网页后按最新选择归类，保留当前进度和仍未选定的异常提示', () => {
  const failed = {stage:'attention' as const, message:'上次没有获得推荐'}
  const picked = task('已手选',{outcome:'web_adopted',automatic:failed})
  const restarted = task('重启后',{outcome:'web_adopted'})
  assert.equal(taskStatus(picked),taskStatus(restarted))
  assert.equal(historyGroup(picked),'other')
  assert.equal(historyGroup({...picked, manualStage:'improve'}),'running')
  assert.equal(historyGroup({...picked, automatic:{stage:'optimizing'}}),'running')
  assert.equal(historyGroup({...picked, outcome:'web_proposed'}),'attention')
  assert.equal(historyGroup({...picked, outcome:'unavailable'}),'attention')
})

test('自动流程结束后以新失败记录为准，正在融合时仍优先显示进度', () => {
  const partial = task('融合失败',{automatic:{stage:'complete'},outcome:'partial'})
  const failed = task('失败',{automatic:{stage:'complete'},outcome:'failed'})
  const running = task('重新融合',{automatic:{stage:'complete'},outcome:'partial',manualStage:'fusion'})
  assert.equal(taskStatus(partial),'部分方案没做完')
  assert.equal(taskStatus(failed),'方案没做完')
  assert.equal(taskStatus(running),'正在融合方案 C')
  assert.deepEqual(selectHistory([partial,failed,running],'attention','',false).visible,[partial,failed])
  assert.equal(historyGroup(running),'running')
  assert.equal(taskStatus(task('正常完成',{automatic:{stage:'complete'},outcome:'options'})),'查看网页效果')
})

test('自动协作只有笼统提醒时，展示已保存的失败范围。活动阶段优先，取消不会变成新失败',()=>{
  const partial = task('网页',{automatic:{stage:'attention',message:'内部信息'},outcome:'partial'})
  assert.equal(taskStatus(partial),'部分方案没做完')
  assert.match(historyNextStep(partial),/各版/)
  assert.equal(taskStatus({...partial,outcome:'failed'}),'方案没做完')
  assert.equal(taskStatus({...partial,automatic:{stage:'cancelled'}}),'已停止')
  assert.match(historyNextStep({...partial,manualStage:'fusion'}),/进度/)
  assert.doesNotMatch(historyNextStep({...partial,manualStage:'verify'}),/采用|失败|内部信息/)
})

test('只依据列表能确认的事实提示下一步，选定、可验收、写入、撤销互不替代',()=>{
  const step = (overrides: Partial<HistoryItem>) => historyNextStep(task('项目',overrides))
  assert.match(step({pairStage:'written'}),/副本.*验收/)
  assert.match(step({pairStage:'passed'}),/验收.*决定/)
  assert.match(step({outcome:'reviewed'}),/写入.*文件/)
  assert.match(step({outcome:'web_proposed'}),/试用/)
  assert.match(step({outcome:'web_adopted'}),/已选网页/)
  assert.match(step({outcome:'merged',pairStage:'passed'}),/原项目.*验证/)
  assert.match(step({outcome:'rolled_back'}),/撤销记录/)
  assert.match(step({outcome:'interrupted'}),/核对.*写入/)
  assert.match(step({outcome:'unavailable',pairStage:'passed'}),/重新核对/)
  for (const data of [{},{pairStage:'interrupted' as const},{pairStage:'written' as const},{outcome:'web_adopted' as const}]) {
    assert.doesNotMatch(step(data),/通过|已采用|已写入|可以采用|重新启动|继续运行|自动重试/)
  }
})

test('网页正式选定后收起旧推荐提示，推荐、失效版本和其他风险仍有明确提醒', async () => {
  const {AutomaticNotice} = await loadComponent<typeof import('../web/task-detail.tsx')>('web/task-detail.tsx')
  const {confirmedWebChoice} = await loadComponent<typeof import('../web/web-versions.tsx')>('web/web-versions.tsx')
  const previous = '三版推荐未完成。可以直接试用已有方案，未自动重试。'
  const display = (versions:WebVersions, message=previous) => renderToStaticMarkup(createElement(AutomaticNotice,{
    automatic:{stage:'attention',pipeline:true,message}, selected:confirmedWebChoice(versions),
  }))
  const picked = {revision:1,adopted:'C',iterations:[]}
  const item:WebIteration = {id:'next',number:1,baseId:'C',request:'修改标题',status:'succeeded',
    model:null,reasoningEffort:null,error:null,path:'example',startedAt:'2026-12-16T00:00:00Z',finishedAt:'2026-12-16T00:01:00Z',
    check:{slot:'优化 1',detail:'正常',ok:true,trials:[]}}
  const next = {revision:3,adopted:item.id,iterations:[item]}
  assert.match(display(picked),/<details.*查看之前的自动协作提醒.*三版推荐未完成/)
  assert.match(display(next,'优化未完成，保留三版推荐和已有文件。'),/<details.*优化未完成/)
  for (const invalid of [{revision:1,proposed:'C',iterations:[]},{...picked,revision:0},
    {...picked,adopted:'不存在'}, {...next,iterations:[{...item,finishedAt:null}]},
    {...next,iterations:[{...item,check:undefined}]}, {...next,iterations:[{...item,number:2}]}]) {
    assert.match(display(invalid),/class="warning" role="status".*三版推荐未完成/)
  }
  assert.match(display(picked,'工作区内容已变化，请重新核对各版。'),/class="warning".*工作区内容已变化/)
})

test('搜索标题和需求，忽略大小写与首尾空格，状态计数跟着搜索变化', () => {
  const tasks = [task('todoA'),task('B',{status:'awaiting_approval',goal:'调整 ToDo 列表'}),
    task('C',{pairStage:'writing',title:'TODO 列表'}),task('D',{pairStage:'failed'}),task('E')]
  const found = selectHistory(tasks,'all','   Todo   ',false)
  assert.deepEqual(found.visible.map(t => t.id),['C','todoA','B'])
  assert.deepEqual(found.counts,{all:3,running:1,attention:1,decision:0,applied:0,other:1})
  assert.deepEqual(selectHistory(tasks,'attention','TODO',false).visible,[tasks[1]])
  assert.deepEqual(selectHistory(tasks,'running','无匹配',false).visible,[])
  assert.deepEqual(tasks.map(t => t.id),['todoA','B','C','D','E'])
})

test('仅默认列表折叠，状态或关键词命中较早的任务也能直接打开', () => {
  const tasks = Array.from({length:7},(_,i) => task('任务'+i))
  const compact = selectHistory(tasks,'all','  ',false)
  assert.deepEqual(compact.visible,tasks.slice(0,4))
  assert.equal(compact.more,3)
  assert.deepEqual(selectHistory(tasks,'all','',true).visible,tasks)
  assert.deepEqual(selectHistory(tasks,'other','',false).visible,tasks)
  assert.deepEqual(selectHistory(tasks,'all','任务',false).visible,tasks)
  assert.equal(selectHistory(tasks,'other','',false).more,0)
})

test('待办优先在折叠前排序，保留正在进行的任务和同组原顺序，不改变搜索命中与计数',()=>{
  const rows = [task('撤销',{outcome:'rolled_back'}),task('已采用',{outcome:'merged'}),task('其他'),
    task('可验收',{pairStage:'passed'}),task('早先失败',{outcome:'failed'}),task('仍在跑',{manualStage:'verify'}),
    task('早先中断',{outcome:'interrupted'})]
  const shown = selectHistory(rows,'all','',false,true)
  assert.deepEqual(shown.visible.map(x=>x.id),['仍在跑','早先失败','可验收','早先中断'])
  assert.equal(shown.more,3)
  const recent = selectHistory(rows,'all','',false,false)
  assert.deepEqual(recent.visible.map(x=>x.id),['仍在跑','撤销','已采用','其他'])
  assert.deepEqual(recent.counts,shown.counts)
  assert.deepEqual(selectHistory(rows,'attention','早先',false,true).visible,[rows[4],rows[6]])
  assert.deepEqual(selectHistory(rows,'all','普通需求',false,true).visible,shown.visible.concat(rows.slice(0,3)))
})

test('并行任务很多时，首屏三类各有一项，展开不会漏掉或重复任何任务',()=>{
  const active = Array.from({length:6},(_,i)=>task('运行'+i,{pairStage:'reviewing'}))
  const rows = [task('已选网页',{outcome:'web_adopted'}), ...active,task('等我',{outcome:'options'}),
    task('故障',{outcome:'failed'}),task('更多',{outcome:'web_proposed'})]
  const {visible,more} = selectHistory(rows,'all','',false,true)
  assert.deepEqual(visible.map(x=>x.id),['运行0','故障','等我',...active.slice(1).map(t=>t.id)])
  assert.equal(more,2)
  assert.deepEqual(selectHistory(rows,'all','',true,true).visible,visible.concat(rows[9],rows[0]))
  const ordinary = selectHistory(rows,'all','',false,false)
  assert.deepEqual(ordinary.visible,active.concat(rows[0]))
  assert.deepEqual(selectHistory(active,'all','',false,true).visible,active)
})

test('项目列表保留优先顺序和确切的下一步，部分读取失败不能误报空项目或零命中', async ()=>{
  const {ProjectHistory} = await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')
  const show = (tasks:HistoryItem[],query='')=>renderToStaticMarkup(createElement(ProjectHistory,{
    tasks,incomplete:true,onSelect:()=>assert.fail(),restore:{taskId:'旧问题',query,filter:'all',expanded:false,priority:true}}))
  const items = [task('已采用',{outcome:'merged'}),task('旧问题',{outcome:'partial'})]
  const html=show(items)
  assert.match(html,/待办优先/)
  assert.match(html,/旧问题.*各版进度.*部分方案没做完.*已采用.*验证常用功能/)
  assert.doesNotMatch(show([]),/还没有协作任务/)
  assert.doesNotMatch(show(items,'没有这个标题'),/没有匹配的任务|找到 0 项/)
})

test('筛选可用键盘操作，旧结果不掩盖新检查，普通任务不宣称成功', async () => {
  const {ProjectHistory} = await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')
  const html = renderToStaticMarkup(createElement(ProjectHistory,{
    tasks:[task('程序'),task('旧版',{manualStage:'verify',pairStage:'failed'}),task('审核',{status:'awaiting_approval'})],
    onSelect:() => assert.fail('筛选前不得打开任何任务'),
  }))
  assert.match(html,/role="group" aria-label="按任务状态筛选"/)
  assert.equal(html.match(/aria-pressed="false"/g)?.length,5)
  assert.match(html,/aria-pressed="true"[^>]*>全部.*进行中.*等你决定.*待处理.*已采用.*其他/)
  assert.match(html,/旧版.*正在检查结果.*程序.*查看任务.*审核.*等你确认/)
  assert.doesNotMatch(html,/普通需求|已完成|已合并|这次没能做完/)
})

test('从详情返回时保留搜索和筛选，用最新状态判断任务是否还命中', async () => {
  const {ProjectHistory} = await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')
  const tasks = [task('列表改动',{pairStage:'attention'}),task('其他改动',{pairStage:'attention'}),
    task('列表筛选',{pairStage:'passed'})]
  const show = () => renderToStaticMarkup(createElement(ProjectHistory,{tasks,
    restore:{taskId:'列表改动',filter:'attention',query:'列表',expanded:false},
    onSelect:()=>assert.fail('返回列表不能重新打开详情')}))
  assert.match(show(),/aria-pressed="true">待处理.*value="列表".*找到 1 项.*列表改动/)
  assert.doesNotMatch(show(),/其他改动|列表筛选/)
  tasks[0].outcome = 'merged'
  assert.match(show(),/找到 0 项.*清除筛选/)
  assert.doesNotMatch(show(),/列表改动/)
})

test('选版、写入和撤销分开显示，网页选择和副本检查不能记成写入', () => {
  const rows = [
    task('等待',{pairStage:'passed'}), task('只改了副本',{pairStage:'written'}),
    task('对比',{outcome:'options'}), task('只选版',{outcome:'reviewed'}),
    task('推荐',{outcome:'web_proposed',automatic:{stage:'complete'}}),
    task('已经应用',{outcome:'merged',pairStage:'attention'}),
    task('已撤销',{outcome:'rolled_back',pairStage:'passed'}),
    task('成品',{outcome:'web_adopted',automatic:{stage:'complete'}}),
    task('暂缓',{outcome:'deferred'}), task('已停',{outcome:'cancelled'}),
    task('不完整',{outcome:'partial'}), task('失败',{outcome:'failed'}),
    task('中断',{outcome:'interrupted'}), task('未核对',{outcome:'unavailable',pairStage:'written'}),
    task('复查',{outcome:'merged',manualStage:'verify'}), task('正在撤销',{manualStage:'merge',outcome:'merged'}),
  ]
  const choose = (filter:Parameters<typeof selectHistory>[1]) => selectHistory(rows,filter,'',false).visible
  assert.deepEqual(choose('decision'),rows.slice(0,5))
  assert.deepEqual(choose('applied'),[rows[5]])
  assert.deepEqual(choose('other'),rows.slice(6,10))
  assert.deepEqual(choose('attention'),rows.slice(10,14))
  assert.deepEqual(choose('running'),rows.slice(14))
  assert.match(taskStatus(rows[3]),/尚未写入/)
  assert.match(taskStatus(rows[6]),/已撤销/)
  assert.match(taskStatus(rows[7]),/网页/)
  assert.equal(selectHistory(rows,'applied','应用',false).counts.applied,1)
  assert.equal(selectHistory(rows,'applied','已撤销',false).visible.length,0)
})
