import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {checkVersion, type LocalReport} from '../shared/local-checks.ts'
import {reviewRepair} from '../web/result-verdict.ts'
import {composeRepair,editIdentity,remainingFeedback,repairContent,repairItems,repairTitle} from '../web/repair-plan.ts'
import {loadComponent} from './render-component.ts'

const {RepairEditor} = await loadComponent<typeof import('../web/repair-editor.tsx')>('web/repair-editor.tsx')
const failure = {id:'jobs-list',label:'列表',file:'private/one.html',status:'fail' as const,detail:'列表变空。',fix:'保留筛选。'}
const report:LocalReport = {version:checkVersion,slot:'A',snapshotHash:'demo',checkedAt:'2026-12-15T07:00:00Z',
  checks:[failure,{...failure,file:'private/two.html'},{...failure,id:'other',label:'未覆盖',status:'skip'}]}
const findings = Array.from({length:5},(_,i) => ({file:'private/find.js',problem:'问题'+i,fix:'建议'+i}))
const items = repairItems(report,['补测有问题。',reviewRepair],findings)
const all = {excluded:[]}
const never = () => assert.fail('打开编辑器不能发起任何操作')
function render(update:Partial<Parameters<typeof RepairEditor>[0]> = {}) {
  return renderToStaticMarkup(createElement(RepairEditor,{slot:'A',applied:false,items,edit:all,limit:2000,
    busy:false,pending:false,save:never,close:never,change:never,...update}))
}

test('其他窗口采用或撤销时保留手写文字，允许取消，核对前不能按旧版新建修复任务', () => {
  for (const props of [{syncing:true},{stale:true}]) {
    const html = render({...props,edit:{excluded:[],custom:'保留我写的反馈'}})
    assert.match(html,/保留我写的反馈.*disabled="">新建修复任务.*class="secondary">取消/s)
    if (props.stale) assert.match(html,/先复制你写的要求/)
  }
})

test('试用时自己写的问题能单独勾选，和自动检查分开，不进任务标题', () => {
  const issue = '点了清空，还是只能看到 <待办>'
  const list = repairItems(report,[],[], '  ' + issue + '\n')
  assert.deepEqual(list.map(item=>item.source),['我的试用','本机检查'])
  assert.equal(list[0].text,issue)
  assert.equal(repairItems(undefined,[],[],'  \n').length,0)
  const html = render({items:list})
  assert.match(html,/我的试用.*点了清空.*&lt;待办&gt;.*本机检查/s)
  assert.doesNotMatch(html,/<待办>/)
  assert.doesNotMatch(repairTitle('B',list,all),/点了清空/)
  assert.doesNotMatch(repairContent(list,{excluded:[0]},2000).text,/点了清空/)
  assert.match(repairContent(list,{excluded:[1]},2000).text,/点了清空/)
})

test('已采用的版本即使没有自动报错，也能填写实际使用中发现的问题', () => {
  const html = render({applied:true,items:[],edit:{excluded:[],custom:'清空筛选后列表是空的'}})
  assert.match(html,/用起来哪里不对.*清空筛选后列表是空的.*等你确认开始.*新建修复任务/s)
  assert.doesNotMatch(html,/disabled=""|已选 0|新建修改任务/)
})

test('相同的本机问题合并并保留次数，完整带入全部 B 意见，不重复写泛泛的修复要求', () => {
  assert.equal(items.length,7)
  assert.deepEqual(items.map(x=>x.count),[2,1,1,1,1,1,1])
  const text = composeRepair(items)
  assert.match(text,/列表变空.*共 2 处.*补测有问题.*7\. B 提醒，问题4 建议4/s)
  assert.doesNotMatch(text,/未覆盖|private|逐条核对 B/)
  assert.equal(composeRepair(repairItems(undefined,[reviewRepair])).includes(reviewRepair),true)
  const many = repairItems({...report,checks:Array.from({length:9},(_,i) => ({...failure,detail:'位置'+i}))})
  assert.match(composeRepair(many),/9\. 列表。位置8/)
})

test('只带入勾选项，按顺序重新编号；全不选时不提交空白任务', () => {
  const value = repairContent(items,{excluded:[0,2,3,4,5]},2000)
  assert.equal(value.ready,true)
  assert.match(value.text,/1\. 补测有问题。\n2\. B 提醒，问题4/)
  assert.doesNotMatch(value.text,/列表变空|问题0|问题3/)
  const none = {excluded:items.map((_,i)=>i)}
  assert.equal(repairContent(items,none,2000).ready,false)
  assert.match(render({edit:none}),/已选 0 \/ 7.*disabled="">新建修复任务/s)
  assert.equal(repairContent(items,{...none,custom:'自己填写'},2000).ready,true)
})

test('手改后使用输入框原文，重验结果、选版或写入状态变化后不能套用旧稿', () => {
  assert.equal(repairContent(items,{...all,custom:'新的要求'},2000).text,'新的要求')
  const identity = editIdentity('A',items)
  assert.equal(editIdentity('A',structuredClone(items)),identity)
  for (const other of [editIdentity('B',items),editIdentity('A',[]),editIdentity('A:merged',items),
    editIdentity('A',items.toReversed()),editIdentity('A',repairItems({...report,checks:[failure]}))]) {
    assert.notEqual(other,identity)
  }
  const html = render({edit:{...all,custom:'改动 <main> 布局'}})
  assert.match(html,/fieldset[^>]*disabled.*以输入框为准.*改动 &lt;main&gt; 布局.*放弃手改/s)
  assert.doesNotMatch(html,/<main>/)
})

test('可用长度与继续任务一致，只拼最后一次共同交接，超过上限一字也不会截断或提交', () => {
  const goal = '字'.repeat(11000)
  const note = '确认需要保留的功能'
  const handoffs = [{target:'both',text:'旧交接'},{target:'both',text:note},{target:'A',text:'单独提醒'}]
  const limit = remainingFeedback({goal,handoffs})
  assert.equal(limit,12000-[goal,note,'在上一版的基础上接着改，保留其他功能。这次的要求是\n'].join('\n\n').length)
  assert.equal(remainingFeedback({goal:'简短',handoffs:[]}),2000)
  assert.equal(remainingFeedback({goal:'字'.repeat(12000),handoffs}),0)
  assert.equal(repairContent(items,{...all,custom:'字'.repeat(limit)},limit).ready,true)
  const custom = '字'.repeat(limit)+'尾'
  const html = render({limit,edit:{...all,custom}})
  assert.ok(html.includes(custom))
  assert.match(html,/精简 1 个字.*disabled="">新建修复任务/s)
  assert.match(render({limit:0}),/占满字数.*disabled="">新建修复任务/s)
})

test('选择修复、继续修改和已采用版的去向明确，打开时不调用助手', () => {
  assert.match(render(),/方案 A 要修哪些.*已选 7 \/ 7.*本机检查.*项目补测.*B 的意见.*先保存要求.*新建修复任务/s)
  assert.match(render({items:[]}),/还想改哪里.*新建修改任务/s)
  assert.match(render({applied:true}),/原项目要修哪些问题.*原项目现在的内容/s)
})

test('原项目修复任务的标题跟随勾选内容，手改后不复用旧问题或摘录私人文字', () => {
  assert.match(repairTitle('A',items,all),/方案 A.*列表等 7 条/)
  const selected = {excluded:[0,2,3,4,5,6]}
  assert.match(repairTitle('B',items,selected),/方案 B.*项目补测$/)
  assert.doesNotMatch(repairTitle('B',items,selected),/列表|B 的意见/)
  assert.equal(repairTitle('A',items,{...selected,custom:'私人文字'}),'修复 · 方案 A 的问题')
})
