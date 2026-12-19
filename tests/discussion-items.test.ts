import assert from 'node:assert/strict'
import test from 'node:test'
import {discussionItems} from '../web/discussion-items.ts'
import type {RunEvent, Slot} from '../web/api.ts'

const answer = (slot:Slot, text:string) => ({slot, kind:'assistant', text} as const)

test('只摘录标有发言人的助手回复，按原文保留归属，用户、工具和状态不能冒充建议', () => {
  const others:Pick<RunEvent,'kind'|'slot'|'text'>[] = [
    {kind:'user',text:'建议用自己的方案'}, {kind:'assistant',text:'助手 B 建议改变数据表'},
    {kind:'info',slot:'A',text:'B 的建议'}, {kind:'tool',slot:'B',text:'任务列表'},
    {kind:'error',slot:'B',text:'请更换账号'},
  ]
  const answers = [...others,answer('A','我先检查一下现有实现。'),answer('A','建议保留原有的新增和删除功能。'),
    answer('B','A 的建议只适用于本地数据，不要直接修改接口。')]
  assert.deepEqual(discussionItems(answers), {items:[
    {slot:'A',text:'建议保留原有的新增和删除功能。',target:'goal'},
    {slot:'B',text:'A 的建议只适用于本地数据，不要直接修改接口。',target:'goal'},
  ],omitted:false})
})

test('按段落、标题、编号和清单区分需求与验收，去重且保留限定条件', () => {
  const parsed = discussionItems([
    answer('A','## 建议\r\n- **按状态筛选**，并保留搜索。\r\n- [ ] 清空后恢复全部。\r\n\r\n**验收标准：**\r\n1. 切到已完成，只看已完成的任务。\r\n2、切回全部，任务数量不变。'),
    answer('B','### 下一步\n* 清空后恢复全部。\n+ 不改现有接口。\n\n验证：清空关键词后仍按状态筛选。'),
  ])
  assert.deepEqual(parsed, {items:[
    {slot:'A',target:'goal',text:'按状态筛选，并保留搜索。'},
    {slot:'A',target:'goal',text:'清空后恢复全部。'},
    {slot:'A',target:'acceptance',text:'切到已完成，只看已完成的任务。'},
    {slot:'A',target:'acceptance',text:'切回全部，任务数量不变。'},
    {slot:'B',target:'goal',text:'不改现有接口。'},
    {slot:'B',target:'acceptance',text:'验证：清空关键词后仍按状态筛选。'},
  ],omitted:false})
})

test('不把代码、过程套话和明文凭据作为可选内容，围栏和私钥跨消息时仍能隔离', () => {
  const parsed = discussionItems([
    answer('A','我会先梳理项目结构。\n~~~~js\n- 偷偷加入\n~~~\n- 仍在代码块里'),
    answer('A','~~~~\n    code();\n- API_KEY = "example"\n- 密码：示例\n- Bearer not-a-real-credential'),
    answer('A','-----BEGIN PRIVATE KEY-----\n不要摘录这一段'),
    answer('A','不要摘录下一段\n-----END PRIVATE KEY-----\n- 建议不要保存用户密码。'),
    answer('B','- 保留登录功能。\n\x60\x60\x60\n不要摘录'),
  ])
  assert.equal(parsed.omitted,true)
  assert.deepEqual(parsed.items.map(item=>item.text),['建议不要保存用户密码。','保留登录功能。'])
})

test('候选有数量上限，优先展示两人明确建议和检查项，超长片段不截断', () => {
  const parsed = discussionItems([
    answer('A','过长'.repeat(500)),
    answer('A',Array.from({length:36},(_,i)=>'- 背景资料 '+i).join('\n')+'\n\n建议把筛选放到搜索栏旁边。'),
    answer('B','- 增加清空按钮。\n- 检查筛选后能否继续添加任务。'),
  ])
  assert.equal(parsed.omitted,true)
  assert.equal(parsed.items.length,8)
  assert.ok(parsed.items.every(item=>!item.text.includes('过长')))
  assert.ok(parsed.items.some(item=>item.slot==='A' && item.text.startsWith('建议')))
  assert.ok(parsed.items.some(item=>item.slot==='B' && item.target==='goal'))
  assert.ok(parsed.items.some(item=>item.slot==='B' && item.target==='acceptance'))
  assert.deepEqual(discussionItems([answer('A','长'.repeat(150000)),answer('B','保留筛选。')]), {
    items:[{slot:'B',target:'goal',text:'保留筛选。'}],omitted:true,
  })
})

test('保留小数、版本号和路径通配符，不把否定标题下的操作单独列成建议', () => {
  const parsed = discussionItems([answer('A', [
    '### 不建议的做法', '- 重写整个模块。', '### 修改建议', '- 保留 **/src/** 规则。',
    '1.2.3 版本还要能打开。', '### 验收标准','3.5 秒内出现结果。',
  ].join('\n'))])
  assert.deepEqual(parsed, {items:[
    {slot:'A',target:'goal',text:'保留 **/src/** 规则。'},
    {slot:'A',target:'goal',text:'1.2.3 版本还要能打开。'},
    {slot:'A',target:'acceptance',text:'3.5 秒内出现结果。'},
  ],omitted:true})
})

test('跳过分行明文凭据、引用里的代码块和不可见控制字符', () => {
  assert.deepEqual(discussionItems([
    answer('A','密钥：\nexample-value\n> ~~~sh\n不要展示\n> ~~~\n- 隐藏\u202E信息'),
    answer('B','建议先保留搜索。'),
  ]), {items:[{slot:'B',text:'建议先保留搜索。',target:'goal'}],omitted:true})
})

test('每位助手的第一条优先展示建议或检查，保留条件标题，背景留在后面', () => {
  const {items} = discussionItems([
    answer('A','当前页面有两栏。\n\n## 仅在结果为空时\n- 增加清除筛选按钮。'),
    answer('B','页面已经有清空按钮。\n\n## 验收标准\n- 选择一个没有匹配结果的日期，应出现清除筛选按钮。'),
  ])
  assert.equal(items.length,4)
  assert.equal(items.find(item=>item.slot==='A')?.text,'仅在结果为空时 增加清除筛选按钮。')
  assert.equal(items.find(item=>item.slot==='B')?.target,'acceptance')
})
