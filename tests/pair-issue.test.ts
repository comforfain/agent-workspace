import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {pairSaveConflict, pairSaveIssue, type PairRun} from '../shared/pair.ts'
import {modelDeniedMessage} from '../shared/model-access.ts'
import {loadComponent} from './render-component.ts'

const {PairPanel} = await loadComponent<typeof import('../web/pair.tsx')>('web/pair.tsx')

function failed(error:string, extra:Partial<PairRun> = {}) {
  const unused = () => assert.fail('显示失败原因不应发起请求')
  const writer = {agentId:'codex',model:'writer',reasoningEffort:null}
  return renderToStaticMarkup(createElement(PairPanel,{projectId:'p',taskId:'t',workspace:'',disabled:false,
    refresh:unused,openTask:unused,pair:{id:'s',taskId:'t',stage:'failed',writer,reviewer:{...writer,model:'reader'},
      startedAt:'2026-12-14T10:00:00Z',finishedAt:'2026-12-14T10:01:00Z',rounds:[],error,...extra}}))
}

test('单人和双人能看到明确原因，未知响应和附在本机提示后的回答不会原样显示', () => {
  for (const mode of [{mode:'solo' as const,reviewer:null},{}]) {
    const network = failed('connect ECONNREFUSED secret',mode)
    assert.match(network,/检查网络/)
    const auth = failed('{"status":401,"error":{"code":"token_expired","message":"secret"}}',mode)
    assert.match(auth,/登录状态/)
    const unknown = failed('{"status":429,"message":"secret"}',mode)
    assert.match(unknown,/暂时还不知道原因/)
    const note = mode.mode ? '副本里没有发现文件改动。' : '副本里没有可审查的改动，未调用 B。'
    const empty = failed(note + '\nsecret\nCryptUnprotectData failed: 2148073483',mode)
    assert.ok(empty.includes(note))
    for (const html of [network,auth,unknown,empty]) {
      assert.doesNotMatch(html,/secret|2148073483|token_expired|确认换模型|自动重试|额度不足/)
    }
  }
})

test('只有记录的旧版本遇到模型拒绝，不假定文件已保存，也不打开换模型重启', () => {
  const rounds = [{summary:'',snapshotHash:'saved',files:[]}]
  const review = failed(modelDeniedMessage('reader'),{rounds})
  assert.match(review,/用不了 reader.*保留了 1 轮修改记录.*暂时不能直接继续.*核对 A 的副本/)
  assert.doesNotMatch(review,/已保留之前的修改|文件已保存|确认换模型|重试/)
  assert.match(failed('默认模型未完成只读评审，未更改人工审查记录。',{rounds}),/助手没能完成检查/)
})

test('结果尚未保存时明确告知恢复方法，不提供停止、重跑或继续修改', () => {
  for (const mode of [{mode:'solo' as const,reviewer:null},{}]) {
    const html = failed(pairSaveIssue,{...mode,stage:'interrupted',savePending:true})
    assert.ok(html.includes(pairSaveIssue))
    assert.match(html,/最后的结果还没保存.*重试保存结果.*不用 AI 额度/)
    assert.doesNotMatch(html,/协作中断|单人修改中断|停止协作|停止本次任务|接着修改|继续检查|换模型|预览采用改动|检查没有全部完成|还没有保存下来的修改记录/)
    assert.doesNotMatch(failed(pairSaveIssue + ' secret',{...mode,stage:'interrupted',savePending:true}), /secret/)
  }
})

test('原记录无法核对时先提示恢复，不建议反复保存或重启助手', () => {
  for (const mode of [{mode:'solo' as const,reviewer:null},{}]) {
    const html = failed('secret',{...mode,stage:'interrupted',savePending:true,saveConflict:true})
    assert.ok(html.includes(pairSaveConflict))
    assert.match(html,/恢复后重新核对.*核对通过后.*不用 AI 额度/)
    assert.doesNotMatch(html,/secret|重试保存结果|检查磁盘空间|确认换模型|继续检查|接着修改|预览修改结果/)
  }
})

test('待补存的结果即使含有网页或模型报错，也不能触发预览、重跑或启动助手', () => {
  const round = {summary:'已改页面',snapshotHash:'latest',files:[{path:'index.html',patch:'',status:'modified' as const}]}
  const denial = "The 'writer' model is not supported when using Codex with a ChatGPT account."
  for (const html of [failed(pairSaveIssue,{stage:'interrupted',savePending:true,rounds:[round]}),
    failed(denial,{savePending:true})]) {
    assert.ok(html.includes(pairSaveIssue))
    assert.match(html,/重试保存结果.*不用 AI 额度/)
    assert.doesNotMatch(html,/预览修改结果|确认换模型|继续检查|查看未完成的改动|<select/)
  }
})
