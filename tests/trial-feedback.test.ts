import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {TrialNote} from '../web/trial-feedback.tsx'
import type {TrialPersistence} from '../web/trial-draft.ts'
import {loadComponent} from './render-component.ts'

const {TrialFeedback,trialDetailLimit} =
  await loadComponent<typeof import('../web/trial-feedback.tsx')>('web/trial-feedback.tsx')

function show(note?:TrialNote, disabled=false, repair=true, persistence?:TrialPersistence) {
  const unexpected = () => assert.fail('展示反馈时不应写入或修复')
  return renderToStaticMarkup(createElement(TrialFeedback,{
    slot:'B', note, disabled, persistence, onChange:unexpected, onRepair:repair ? unexpected : undefined,
  }))
}

test('没有总结也能选择试用感受，初始不预选，不把用户反馈写成验收结论',()=>{
  const blank = show()
  assert.match(blank,/方案 B，试过了吗？.*用着正常.*发现问题.*只.*当前标签页.*刷新后.*不会自动发给助手/s)
  assert.doesNotMatch(blank,/aria-pressed="true"|清除反馈|textarea|准备修复/)
  const ok = show({outcome:'ok'})
  assert.match(ok,/aria-pressed="true">用着正常.*清除反馈/s)
  assert.doesNotMatch(ok,/验收通过|已采用|textarea|准备修复/)
})

test('区分新保存和刚恢复的试用反馈，读屏提示不随输入文字或字数改变',()=>{
  const message = (detail:string, state:TrialPersistence) => {
    const html = show({outcome:'issue',detail},false,true,state)
    assert.match(html,/请勿填写密码或密钥/)
    const status = html.match(/<span [^>]*role="status"[^>]*>([^<]+)<\/span>/)?.[1]
    assert.ok(status)
    assert.match(status,/当前标签页.*不会自动发给助手/)
    return status
  }
  assert.match(message('按钮失灵','restored'),/已恢复/)
  const saved = message('点','saved')
  assert.match(saved,/已保存.*刷新后/)
  assert.equal(saved,message('点击后没反应','saved'))
})

test('存储失败不会误报已保存或清掉正在输入的文字，旧记录损坏、清除失败都有说明',()=>{
  const blocked = show({outcome:'issue',detail:'输入框消失'},false,true,'unavailable')
  assert.match(blocked,/刷新后可能丢失.*输入框消失/s)
  const failed = show(undefined,false,true,'clear-failed')
  assert.match(failed,/清除反馈/)
  assert.match(failed,/没能清除.*刷新后可能再出现/)
  const invalid = show(undefined,false,true,'invalid')
  assert.match(invalid,/损坏.*已忽略/)
  for(const html of [blocked,failed,invalid]) {
    assert.match(html,/当前标签页.*不会自动发给助手/)
    assert.doesNotMatch(html,/已保存|已恢复|刷新后还在/)
  }
})

test('保留问题原文并作为纯文本展示，只有可以交给修复编辑器时才显示入口',()=>{
  const note:TrialNote = {outcome:'issue',detail:'点了 <b>清空</b>，列表仍然为空。'}
  const html = show(note)
  assert.match(html,/aria-pressed="true">发现问题.*清除反馈.*做了什么，哪里不对？/s)
  assert.match(html,new RegExp('maxLength="' + trialDetailLimit + '"','i'))
  assert.match(html,/&lt;b&gt;清空&lt;\/b&gt;.*<button(?![^>]*disabled)[^>]*>准备修复/s)
  assert.doesNotMatch(html,/<b>|<form|提交|已发送/)
  assert.doesNotMatch(show(note,false,false),/准备修复/)
})

test('空白、超出上限和忙碌状态都不能准备修复，忙碌时也不能更改反馈',()=>{
  for (const detail of ['', '　 \n\t', '字'.repeat(trialDetailLimit + 1)]) {
    assert.match(show({outcome:'issue',detail}),/<button[^>]*disabled[^>]*>准备修复/)
  }
  const busy = show({outcome:'issue',detail:'列表为空'},true)
  assert.match(busy,/<textarea[^>]*disabled/)
  assert.doesNotMatch(busy,/<button(?![^>]*disabled)/)
})
