import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {CopyEntry,CopyGroup,CopyResult} from '../shared/project-copies.ts'
import {loadComponent} from './render-component.ts'

const {CopyTask,copyTotals,ProjectCopies} =
  await loadComponent<typeof import('../web/project-copies.tsx')>('web/project-copies.tsx')
const items:CopyEntry[] = (['A','B','C','web'] as const).map(slot=>({
  slot,key:slot,branch:'agent-workspace/记录/'+slot,iteration:slot === 'web' ? 2 : null,
  path:'D:\\临时副本\\'+slot+'\\书架 & 笔记',hasSession:slot === 'A',
}))
const group:CopyGroup = {id:'t',title:'书架 <搜索>',createdAt:'2026-03-01T08:00:00Z',status:'ready',copies:items}
const unused = ():never=>assert.fail('展示副本时不能执行检查、跳转或打开目录')
const size = {bytes:2048,files:4,partial:false}
const clean:CopyResult = {state:'clean',size}
const changed:CopyResult = {state:'modified',size}

test('副本汇总只累加已读文件，缺失、未查、读取不全和使用中的副本都不算完整结果',()=>{
  const results = new Map<string,CopyResult>()
  assert.deepEqual(copyTotals(items,results),{measured:0,bytes:0,checked:0,modified:0,attention:0,partial:true})
  results.set('A',clean).set('B',changed).set('C',{state:'missing'}).set('web',{state:'busy'})
  assert.deepEqual(copyTotals(items,results),{measured:2,bytes:4096,checked:4,modified:1,attention:2,partial:true})
  results.set('C',{state:'unknown',size}).set('web',{state:'modified',size:{...size,partial:true}})
  assert.deepEqual(copyTotals(items,results),{measured:4,bytes:8192,checked:4,modified:2,attention:2,partial:true})
  results.set('C',clean).set('web',clean)
  assert.equal(copyTotals(items,results).partial,false)
})

test('任务副本区标明会话、改动和各版位置，缺失或登记异常时禁止打开目录',()=>{
  const results = new Map<string,CopyResult>([['A',clean],['B',changed],['C',{state:'missing'}],['web',{state:'invalid'}]])
  const html = renderToStaticMarkup(createElement(CopyTask,{group,results,check:unused,canOpen:true,viewTask:unused}))
  assert.match(html,/书架 &lt;搜索&gt;.*4 份.*部分统计 4 KB.*查看任务/)
  assert.match(html,/副本 A.*无额外改动.*已有会话.*建议保留.*书架 &amp; 笔记/)
  assert.match(html,/副本 B.*有变化.*请保留.*融合版 C.*目录缺失.*网页优化版 2.*登记异常/)
  assert.equal(html.match(/打开副本文件夹/g)?.length,2)
  assert.doesNotMatch(html,/安全删除|可直接清理|清空|确认删除/)
})

test('恢复结果留在目标副本旁，避免用户在长列表中找不到确认消息',()=>{
  const results = new Map<string,CopyResult>([['A',changed],['B',clean]])
  const props = {group,results,check:unused,canOpen:true,versions:unused}
  const html = renderToStaticMarkup(createElement(CopyTask,{...props,restored:{key:'B',count:0}}))
  assert.match(html,/副本 A.*归档改动.*副本 B.*无额外改动.*已按初始版本重建副本.*原项目未改动/)
  assert.equal(html.match(/重建副本/g)?.length,1)
  assert.match(renderToStaticMarkup(createElement(CopyTask,{...props,restored:{key:'A',count:2}})),/副本 A.*已恢复 2 项改动.*副本 B/)
})

test('尚未检查不把大小显示成零，运行中和只读核对不完整时不提供打开操作',()=>{
  const results = new Map<string,CopyResult>([['A',{state:'unknown',size}],['B',{state:'busy'}]])
  const html = renderToStaticMarkup(createElement(CopyTask,{group,results,check:unused,canOpen:true}))
  assert.match(html,/需核对.*工作树锁.*使用中.*待检查.*单独检查/)
  assert.doesNotMatch(html,/打开副本文件夹|查看任务|0 字节/)
  assert.match(renderToStaticMarkup(createElement(ProjectCopies,{
    path:'D:\\书架',url:'/projects/one',canOpen:false,queued:false,
  })),/正在读取副本列表/)
})
