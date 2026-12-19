import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {loadComponent} from './render-component.ts'
import {manualLimits} from '../web/manual-task.ts'

const {DiscussionPicks, pickEdit} =
  await loadComponent<typeof import('../web/discussion-picks.tsx')>('web/discussion-picks.tsx')
type Props = Parameters<typeof DiscussionPicks>[0]
const items: Props['items'] = [
  {slot:'A',text:'增加状态筛选',target:'goal'},
  {slot:'A',text:'使用项目已有组件',target:'goal'},
  {slot:'B',text:'清空筛选后，全部任务重新出现',target:'acceptance'},
]
const stop = () => assert.fail('浏览建议不能改动草稿')
function show(props: Partial<Props> = {}) {
  return renderToStaticMarkup(createElement(DiscussionPicks, {
    items, omitted:false, goal:'原需求', acceptance:'', disabled:false, onGoal:stop, onAcceptance:stop, ...props,
  }))
}

test('先展示两位助手的建议，目标栏清楚，所有操作均不提交表单', () => {
  const html = show()
  assert.match(html,/选用讨论建议.*A 分析.*增加状态筛选.*加入需求.*加入检查要求.*B 补充.*清空筛选后/)
  assert.match(html,/展开其余 1 条/)
  assert.doesNotMatch(html,/使用项目已有组件/)
  assert.equal(html.match(/<button /g)?.length,5)
  assert.equal(html.match(/<button type="button"/g)?.length,5)
  assert.equal(show({disabled:true}).match(/<button [^>]*disabled=""/g)?.length,4)
  assert.match(show({items:[]}),/没有.*建议.*原问题/)
  assert.match(show({omitted:true}),/部分内容.*原对话/)
})

test('整条建议使用纯文本显示，长建议须先展开，已有文字不能被按钮误删', () => {
  const text = '<script>alert(0)</script>' + '说明'.repeat(100)
  const html = show({items:[{...items[0],text}]})
  assert.match(html,/&lt;script&gt;.*查看全文/)
  assert.doesNotMatch(html,/<script>|加入需求|加入检查要求/)
  const added = show({goal:'原需求\n增加状态筛选',acceptance:items[2].text,items:[items[0],items[2]]})
  assert.match(added,/需求中已有.*检查要求中已有/)
  assert.doesNotMatch(added,/撤销|加入需求|加入检查要求/)
})

test('追加与按任意次序撤销保留原文，文本框有手写改动后不再覆盖', () => {
  const original = '  原始内容\n  需要保留的缩进  \n'
  const a = pickEdit('goal',original,items[0].text)
  assert.equal(a.kind,'add')
  assert.equal(a.value,original+items[0].text)
  const b = pickEdit('goal',a.value,items[1].text,a.edits)
  assert.equal(b.kind,'add')
  assert.equal(b.value,a.value+'\n'+items[1].text)
  const removeA = pickEdit('goal',b.value,items[0].text,b.edits)
  assert.equal(removeA.kind,'undo')
  assert.equal(removeA.value,original+items[1].text)
  const removeB = pickEdit('goal',removeA.value,items[1].text,removeA.edits)
  assert.equal(removeB.kind,'undo')
  assert.equal(removeB.value,original)
  const changed = b.value+'\n我手写的要求'
  assert.equal(pickEdit('goal',changed,items[0].text,b.edits).kind,'existing')
  const c = pickEdit('goal',changed,items[2].text,b.edits)
  assert.equal(c.kind,'add')
  const undoC = pickEdit('goal',c.value,items[2].text,c.edits)
  assert.equal(undoC.kind,'undo')
  assert.equal(undoC.value,changed)
})

test('独立检查需求和验收字数，整条加入，不能悄悄截断', () => {
  for (const field of ['goal','acceptance'] as const) {
    const text = '添加筛选'
    const value = '甲'.repeat(manualLimits[field]-text.length-1)
    assert.equal(pickEdit(field,value,text).kind,'add')
    assert.equal(pickEdit(field,value+'乙',text).kind,'limit')
  }
  const html=show({items:[items[0]],acceptance:'字'.repeat(manualLimits.acceptance)})
  assert.match(html,/检查要求.*超出.*字/)
  assert.equal(html.match(/<button [^>]*disabled=""/g)?.length,1)
})

test('完整建议行忽略列表符和句末标点，否定句与原句保持区别', () => {
  assert.equal(pickEdit('goal','标题\n  - 增加状态筛选。\r\n',items[0].text).kind,'existing')
  assert.equal(pickEdit('goal','1. 增加状态筛选',items[0].text).kind,'existing')
  assert.equal(pickEdit('acceptance','3.5 秒内完成','4.5 秒内完成').kind,'add')
  assert.equal(pickEdit('acceptance','1. 3.5 秒内完成','3.5 秒内完成').kind,'existing')
  assert.equal(pickEdit('goal','不要清空','清空').kind,'add')
})
