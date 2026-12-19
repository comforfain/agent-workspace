import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement, Fragment} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {checkVersion, type LocalReport} from '../shared/local-checks.ts'
import {resultVerdict} from '../web/result-verdict.ts'
import {loadComponent} from './render-component.ts'

const {ResultGuide, guideAction} = await loadComponent<typeof import('../web/result-brief.tsx')>('web/result-brief.tsx')
const {ReviewPicker, ReviewSummary} = await loadComponent<typeof import('../web/result-review.tsx')>('web/result-review.tsx')
const stop = () => assert.fail('展示检查结果不能自动发起操作')
const inventory = {status:'complete' as const,missingCount:0,samples:[]}
const a:LocalReport = {
  slot:'A', version:checkVersion, snapshotHash:'a'.repeat(64), checkedAt:'2026-12-15T01:20:00Z',
  checks:[{id:'markdown-count',file:'task-count.mjs',label:'统计任务',status:'pass',detail:'正常'}],
}
const b = {...a,slot:'B',snapshotHash:'b'.repeat(64)}

// 静态渲染不会执行读取采用记录的副作用。在同一页组合实际的首屏、选版和验收组件。
function page({compare=false,slot=compare ? '' : 'A',verified=false,error,applied=false,checking=false,repair=false,hasBoard=false}: {
  compare?:boolean; slot?:string; verified?:boolean; error?:string; applied?:boolean; checking?:boolean; repair?:boolean
  hasBoard?:boolean
} = {}) {
  const inputs = compare ? [a,b].map(report => ({slot:report.slot,hash:report.snapshotHash,inventory,
    ...(verified ? {fresh:report} : {previous:report})})) : []
  const local = slot === 'A' ? a : slot === 'B' ? b : undefined
  const hash = local?.snapshotHash ?? ''
  const verdict = resultVerdict({slot,hash,local,inventory,applied,review:repair ? 'changes' : undefined})
  const props:Parameters<typeof ResultGuide>[0] = {
    state:applied ? 'merged' : undefined, slot, hash, current:local, verified:!!slot && verified, checking, failed:!!error,
    canCheck:true, repair, deleted:false, verdict, inputs, disabled:checking, hasBoard,
    check:stop, choose:compare ? stop : undefined, previewChange:error && !applied ? undefined : stop,
    prepare:repair || applied ? stop : undefined,
  }
  const action = guideAction(props)
  const html = renderToStaticMarkup(createElement(Fragment,null,
    createElement(ResultGuide,props),
    compare && createElement(ReviewPicker,{inputs,selected:slot,disabled:checking,choose:stop,start:stop,
      hasOverview:true,selectionAbove:!!props.choose && !props.hasBoard,guideAction:action}),
    slot && createElement(ReviewSummary,{slot,applied,verified,disabled:checking,checking,error,local,
      inventory,supplemented:false,verdict,start:stop,guideAction:action}),
  ))
  // 只计按钮，说明和标题中提到同样文字不算第二个操作。读屏说明也必须能定位到唯一元素。
  const buttons = Array.from(html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g), ([,attrs,body]) => {
    const scope = attrs.match(/aria-describedby="([^"]+)"/)?.[1]
    if (scope) assert.equal(html.split('id="' + scope + '"').length - 1,1,scope)
    return {label:body.replace(/<[^>]+>/g,'').trim(),disabled:attrs.includes('disabled=')}
  })
  const checks = buttons.filter(item => /^(?:一键验收|重新验收|验收)/.test(item.label)).map(item => item.label)
  return {buttons,checks,html}
}

test('单版从自动检查到重新验收，每个阶段只提供一个可执行的验收入口', () => {
  assert.deepEqual(page().checks,['一键验收'])
  const pending = page({checking:true})
  assert.deepEqual(pending.checks,[])
  assert.doesNotMatch(pending.html,/试过什么|本机自动检查/)
  assert.ok(pending.buttons.every(button => button.disabled))
  const failed = page({error:'无法读取副本'})
  assert.deepEqual(failed.checks,['重新验收'])
  assert.match(failed.html,/失败原因.*无法读取副本/)
  assert.doesNotMatch(failed.html,/试过什么|这次没能完成验收.*这次没能完成验收/)
  const verified = page({verified:true})
  assert.deepEqual(verified.checks,['重新验收'])
  assert.ok(verified.buttons.some(button => button.label.includes('预览采用')))
})

test('首屏优先修复时，检查入口仍可用', () => {
  const repair = page({repair:true})
  assert.ok(repair.buttons.some(button => button.label === '准备修复'))
  assert.deepEqual(repair.checks,['一键验收'])
})

test('采用后首屏直接验收当时版本，保留反馈和撤销入口，不能把副本验收算作复查', () => {
  const applied = page({applied:true})
  assert.deepEqual(applied.checks,['验收已采用版本'])
  assert.match(applied.html,/采用前的副本记录.*验收已采用版本.*反馈新问题.*查看撤销范围/)
  assert.match(applied.html,/当时采用的版本，不包括之后的改动.*不用 AI 额度/)
  assert.doesNotMatch(applied.html,/只检查副本|可以考虑用这版|预览采用改动/)
  assert.ok(applied.buttons.some(button => button.label === '查看撤销范围'))
  const checked = page({applied:true,verified:true})
  assert.deepEqual(checked.checks,['重新验收'])
  assert.match(checked.html,/试过的功能都正常.*当时保存的版本.*常用操作/)
  const failed = page({applied:true,error:'文件没能核对上'})
  assert.deepEqual(failed.checks,['重新验收已采用版本'])
  assert.match(failed.html,/重新验收已采用版本.*查看撤销范围/)
  assert.doesNotMatch(failed.html,/已通过的操作有|本次验收|准备修复/)
  assert.ok(page({applied:true,checking:true}).buttons.every(b=>b.disabled))
})

test('尚未选版只出现一次两版验收，选择 A 或 B 后单版和两版操作各一个', () => {
  const initial = page({compare:true})
  assert.deepEqual(initial.checks,['验收两版'])
  assert.deepEqual(initial.buttons.filter(b => b.label.startsWith('查看方案')).map(b => b.label),['查看方案 A','查看方案 B'])
  assert.doesNotMatch(initial.html,/review-switch|先选一版看看/)
  assert.match(page({compare:true,hasBoard:true}).html,/review-switch/)
  assert.deepEqual(page({compare:true,verified:true}).checks,['重新验收两版'])
  for (const slot of ['A','B']) {
    const selected = page({compare:true,slot})
    assert.deepEqual(selected.checks.sort(),['验收方案 ' + slot,'验收两版'].sort())
    assert.match(selected.html,/选择要验收的方案/)
    assert.doesNotMatch(selected.html,/review-switch/)
    assert.ok(selected.buttons.some(b => b.label === (slot === 'A' ? '查看方案 B' : '查看方案 A')))
  }
})

test('先验收两版再看详情时，每张卡片能打开自己的报告，无需先选版或重新验收', () => {
  for (const hasBoard of [false,true]) {
    const both = page({compare:true,verified:true,hasBoard})
    assert.doesNotMatch(both.html,/href="#result-review"|正在查看|预览采用/)
    assert.deepEqual(both.buttons.filter(b => b.label.endsWith('的验收详情') && !b.disabled).map(b => b.label),
      ['查看 A 的验收详情','查看 B 的验收详情'])
    assert.deepEqual(both.checks,['重新验收两版'])
    if (hasBoard) assert.match(both.html,/href="#result-preview".*看页面效果/)
  }
  const selected = page({compare:true,slot:'B',verified:true})
  assert.match(selected.html,/href="#result-review".*查看 A 的验收详情.*方案 B 的验收结果/)
  assert.doesNotMatch(selected.html,/查看 B 的验收详情/)
  assert.equal(selected.buttons.filter(b => b.label === '预览采用改动').length,1)
})
