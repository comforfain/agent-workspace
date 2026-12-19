import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {FollowUpResult} from '../shared/follow-up.ts'
import {loadComponent} from './render-component.ts'

const {RepairFollowUp,RepairStart} = await loadComponent<typeof import('../web/repair-follow-up.tsx')>('web/repair-follow-up.tsx')

test('新建采用后修复任务，先分清已解决和仍存在的问题，不启动助手', () => {
  const snapshotHash = 'a'.repeat(64)
  const html = renderToStaticMarkup(createElement(RepairStart,{disabled:true, openTask:() => assert.fail(),repair:{
    sourceTaskId:'original',choice:'B',snapshotHash,applied:true,
    baseline:{snapshotHash,choice:'B',version:1,reviewCount:0,incomplete:false,before:['pass','skip','fail'],
      issues:['ok.json','missing.json','bad.json'].map(file => ({file,id:'syntax',label:'格式'}))},
  }}))
  assert.match(html,/方案 B.*disabled="".*查看原任务.*保留后来提交的改动.*1 项仍有问题.*1 项没测到.*1 项已经正常/s)
  assert.match(html,/bad.json.*missing.json.*ok.json/s)
  assert.doesNotMatch(html,/本次修好|已全部通过|自动采用/)
})

function render(input: Partial<FollowUpResult> = {}) {
  const result: FollowUpResult = {choice: 'A', rows: [], reviewCount: 0, incomplete: false, ...input}
  return renderToStaticMarkup(createElement(RepairFollowUp, {result}))
}

test('没有旧问题就不占位置，旧记录不完整时必须说明范围', () => {
  assert.equal(render(), '')
  const html = render({incomplete: true})
  assert.match(html, /上次的问题，这次怎么样了？.*原任务方案 A.*记录不完整.*无法核对/)
  assert.doesNotMatch(html, /<details|项通过|全部修好|可以采用/)
})

test('检查数量在折叠时可见，明细按仍有问题、没测到、通过排列，保留同名的不同文件', () => {
  const rows: FollowUpResult['rows'] = [
    {file:'a.js', label:'语法', status:'pass'},
    {file:'old.html', label:'筛选', status:'skip'},
    {file:'b.js', label:'语法', status:'fail'},
    {file:'main.js', label:'排序', status:'fail'},
  ]
  const original = structuredClone(rows)
  const html = render({rows, choice:'B', reviewCount:2, incomplete:true})
  assert.deepEqual(rows, original)
  assert.match(html, /<section[^>]*aria-labelledby="([^"]+)"[^>]*>.*<h4 id="\1">上次的问题，这次怎么样了？.*原任务方案 B/)
  assert.match(html, /<details><summary>.*本机检查.*2 项仍有问题.*1 项这次没测到.*1 项通过.*逐项核对.*<\/summary>/)
  assert.match(html, /<ul[^>]*aria-label="[^"]+"[^>]*tabindex="0"[^>]*>.*仍有问题.*语法.*b\.js.*排序.*main\.js.*这次没测到.*筛选.*old\.html.*通过.*语法.*a\.js/i)
  assert.match(html, /记录不完整/)
  assert.match(html, /助手 B.*2 条意见.*核对/)
  assert.doesNotMatch(html, /全部修好|可以采用|全部通过|<form|<button|<a\b/)
})

test('助手意见不计入本机通过数，没有本机记录就不提供空明细', () => {
  const html = render({reviewCount:3})
  assert.match(html, /助手 B.*3 条意见.*核对.*不能逐条确认/)
  assert.doesNotMatch(html, /<details|项通过|没测到|记录不完整/)
})

test('已采用的项目把本轮转为通过、开始前正常和缺少对照分开呈现', () => {
  const html = render({choice:'B', rows:[
    {file:'a.js',label:'搜索',before:'pass',status:'pass'},
    {file:'b.js',label:'排序',before:'skip',status:'pass'},
    {file:'c.js',label:'筛选',before:'fail',status:'pass'},
  ]})
  assert.match(html,/原任务方案 B.*<summary>.*1 项转为通过.*1 项这次通过（开始前没测到）.*1 项开始前已正常.*<\/summary>/)
  assert.match(html,/<ul .*转为通过.*筛选.*这次通过（开始前没测到）.*排序.*开始前已正常.*搜索/)
  assert.doesNotMatch(html,/3 项通过|已修好|这次修复|全部正常/)
})

test('上次通过但这次又出问题或没测到时，不归到开始前已正常', () => {
  const html = render({rows:[
    {file:'a.js',label:'筛选',before:'pass',status:'skip'},
    {file:'b.js',label:'搜索',before:'pass',status:'fail'},
    {file:'c.js',label:'提交',before:'fail',status:'fail'},
    {file:'d.js',label:'删除',before:'skip',status:'fail'},
  ]})
  assert.match(html,/1 项再次出问题.*1 项仍有问题.*1 项这次有问题.*1 项这次没测到.*<\/summary>/)
  assert.match(html,/<ul .*再次出问题.*搜索.*仍有问题.*提交.*这次有问题.*删除.*这次没测到.*筛选/)
  assert.doesNotMatch(html,/开始前已正常|通过|已修好/)
})

test('单独保留上次的补测说明，原文逐行显示，不拿补测说明推断本次通过数量', () => {
  assert.equal(render({supplement:[]}), '')
  const html = render({supplement:['网页检查还有疑问。', '上次的 <Python> 补测还需要再试。']})
  assert.match(html, /原任务方案 A.*<p>网页检查还有疑问。<\/p><p>上次的 &lt;Python&gt; 补测还需要再试。<\/p>/)
  assert.doesNotMatch(html, /<details|项通过|没测到|<Python>|助手 B/)
})

test('有原任务才显示核对入口，渲染不跳转，忙碌时不能切走', () => {
  const result:FollowUpResult = {choice:'B',rows:[],reviewCount:1,incomplete:false}
  const openSource = () => assert.fail('显示时不跳转')
  assert.match(renderToStaticMarkup(createElement(RepairFollowUp,{result,openSource,disabled:true})),/disabled="">查看原任务/)
  assert.doesNotMatch(render(result),/查看原任务/)
})

test('检查名和文件名只作为文字展示，缺文件名时不猜测路径', () => {
  const html = render({rows:[
    {file:'<script>.html', label:'<img src=x>', status:'pass'},
    {file:'', label:'提交结果', status:'skip'},
  ]})
  assert.match(html, /提交结果.*未记录文件名.*&lt;img src=x&gt;.*<bdi>&lt;script&gt;\.html<\/bdi>/)
  assert.doesNotMatch(html, /<script|<img|助手 B|全部修好|可以采用/)
})
