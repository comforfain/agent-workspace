import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {Competition} from '../server/competition-store.ts'
import type {Advice} from '../shared/advice.ts'
import {previewVersion, type PreviewResponse} from '../shared/preview.ts'
import {loadComponent} from './render-component.ts'

const {Decision}=await loadComponent<typeof import('../web/decision.tsx')>('web/decision.tsx')
const {LoadedPreview,PreviewBoard}=await loadComponent<typeof import('../web/preview.tsx')>('web/preview.tsx')
const stop=()=>assert.fail('显示已有评审不应启动新的操作')
const now='2026-12-15T00:00:00Z'
const timing={startedAt:now,finishedAt:now,model:null,reasoningEffort:null}

function record(slots:string[]):Competition {
  return {...timing,id:'comparison',taskId:'task',status:'succeeded',target:{branch:'main',head:'base'},
    lanes:[],handoffRevision:null,candidates:slots.map(slot=>({
      id:'c'+slot,slot,path:slot,branch:slot,kind:slot==='C'?'fusion':'implementation',
      executions:[{...timing,id:'e'+slot,slot,status:'succeeded',nativeSessionId:null,usage:null,
        summary:'',error:null,commands:[],files:[]}],
    }))}
}

function web(slots=['A','B']) {
  const competition=record(slots)
  const items=slots.map(slot=>({slot,candidateId:'c'+slot,executionId:'e'+slot,componentId:'component'+slot,
    snapshotHash:'hash'+slot,entry:'index.html',html:'',styles:{},images:{}}))
  const response:PreviewResponse={competitionId:competition.id,runId:null,items}
  const version=previewVersion(items)!
  const code:Advice={choice:'A',reason:'处理了空输入',caution:'试试边界',model:null,runId:version}
  const checks=slots.map(slot=>({slot,ok:true,trials:[],detail:''}))
  if (slots.length===2) response.automatic={checks,version,advice:code}
  else competition.fusion={...competition.candidates[2].executions[0],slot:'C',kind:'web',status:'succeeded',
    path:'C',branch:'C',version,checks,keepA:'列表',keepB:'筛选',baseRunId:null,suiteHash:null,
    sourceHashes:{A:'hashA',B:'hashB'}}
  const show=()=>renderToStaticMarkup(createElement(LoadedPreview,{response,competition,closed:false,
    disabled:false,busy:false,onBusy:stop,refresh:stop,starting:false,startError:'',onStart:stop}))
  return {show,response,competition,code}
}

test('代码和首屏意见有分歧时说清依据，不替用户突出其中一版',()=>{
  const {response,code,show}=web()
  response.reviews={visual:{...code,size:'desktop',choice:'B',reason:'字号更清晰'}}
  const html=show()
  assert.match(html,/看代码，AI 更推荐 A。看电脑首屏，AI 更推荐 B.*同一项操作/)
  assert.doesNotMatch(html,/AI 建议先看|AI 推荐方案|已采纳/)
  response.reviews.visual!.choice='A'
  assert.match(show(),/代码和电脑首屏两次评审都推荐方案 A/)
  response.reviews.visual!.choice=null
  assert.match(show(),/代码更看好 A，电脑首屏没分出高下/)
  code.choice=null
  assert.match(show(),/两次评审都没选出更好的一版/)
  assert.doesNotMatch(show(),/AI 建议先看|AI 推荐方案/)
})

test('有新点评时分清是否看过本机检查，错版或损坏的记录不回退到旧推荐',()=>{
  const {response,code,show}=web()
  response.reviews={code:{...code,choice:'B',reason:'提示更清楚'}}
  assert.match(show(),/AI 推荐方案 B.*仅比较代码，未看到画面/)
  assert.doesNotMatch(show(),/处理了空输入|依据代码和本机检查记录/)
  response.reviews.code!.runId='expired'
  assert.match(show(),/评审和当前版本对不上/)
  assert.doesNotMatch(show(),/处理了空输入|提示更清楚|AI 推荐方案|AI 建议先看/)
  response.reviews.code={...code,choice:'C'}
  assert.doesNotMatch(show(),/处理了空输入|AI 推荐方案/)
  response.reviews.code={...code,caution:' '}
  assert.doesNotMatch(show(),/处理了空输入|AI 推荐方案/)
  response.reviews.code={...code,choice:null}
  assert.match(show(),/AI 没选出更好的一版/)
  response.automatic!.checks[0].unconfirmed=true
  assert.doesNotMatch(show(),/AI 没选出更好的一版|AI 推荐方案|处理了空输入/)
})

test('候选执行仍在收尾或和当前页面不匹配时不引用已有点评',()=>{
  const {competition,response,show}=web()
  const latest=competition.candidates[1].executions[0]
  latest.finishedAt=null
  assert.doesNotMatch(show(),/AI 推荐方案|处理了空输入|AI 建议先看/)
  latest.finishedAt=now
  latest.slot='A'
  assert.doesNotMatch(show(),/AI 推荐方案|处理了空输入|AI 建议先看/)
  latest.slot='B'
  response.competitionId='other'
  assert.doesNotMatch(show(),/AI 推荐方案|处理了空输入|AI 建议先看/)
})

test('三版推荐只能解释当前三版，过期、没有赢家或已经选定时不代替用户选择',()=>{
  const {response,code,show}=web(['A','B','C'])
  response.recommendation={...code,size:'desktop',comparison:response.items.map(({slot})=>({slot,visual:'布局',code:'交互'}))}
  assert.match(show(),/可以先试方案 A.*不会替你做选择/)
  response.recommendation.choice=null
  assert.match(show(),/用同一项操作试试三版/)
  assert.doesNotMatch(show(),/可以先试方案|AI 推荐方案/)
  response.recommendation.runId='old'
  assert.match(show(),/上次的综合评审和这三版对不上/)
  assert.doesNotMatch(show(),/处理了空输入|AI 推荐方案/)
  const board=renderToStaticMarkup(createElement(PreviewBoard,{adopted:'B',recommended:'A',
    views:['A','B','C'].map(slot=>({slot,name:'助手',page:{limited:false,srcDoc:'原版'}}))}))
  assert.match(board,/已采纳/)
  assert.doesNotMatch(board,/AI 推荐|preview-recommended/)
})

test('函数的检查、保存选择与 AI 建议分开说明，不显示过期或不合格的建议',()=>{
  const competition=record(['A','B'])
  competition.acceptance={id:'run',suiteHash:'suite',finishedAt:now,
    suite:{modulePath:'a.mjs',exportName:'sum',cases:[{name:'相加',args:[2,3],expected:5}]},
    lanes:competition.candidates.map(({id,slot})=>({slot,candidateId:id,executionId:'e'+slot,
      passed:1,elapsedMs:5,sourceHash:'source',results:[{status:'passed'}],
      snapshot:{id:'s'+slot,hash:'hash'+slot,baseCommit:'base',files:[]}}))}
  competition.review={id:'pick',runId:'run',choice:'B',reviewedAt:now,candidateId:'cB',snapshotId:'sB',
    snapshotHash:'hashB',targetBranch:'main',targetHead:'base'}
  const advice:Advice={choice:'A',runId:'run',model:null,reason:'说明'.repeat(80),caution:'<script>风险</script>'}
  const show=()=>renderToStaticMarkup(createElement(Decision,{competition,advice,disabled:false,busy:false,onBusy:stop,onAdvice:stop}))
  const html=show()
  assert.match(html,/你已选方案 B.*AI 推荐方案 A.*<details.*查看理由和注意事项.*&lt;script&gt;/)
  assert.equal(html.split(advice.reason).length,2)
  assert.doesNotMatch(html,/<details[^>]*open|<script>|已写入原项目/)
  competition.review.snapshotHash='other'
  advice.runId='older'
  assert.doesNotMatch(show(),/你已选方案|AI 推荐方案|风险/)
  advice.runId='run'
  competition.acceptance.lanes[0].results[0].status='failed'
  competition.acceptance.lanes[0].passed=0
  assert.match(show(),/上次的建议和本轮检查对不上/)
  assert.doesNotMatch(show(),/AI 推荐方案|风险/)
  competition.acceptance.lanes[0]=competition.acceptance.lanes[1]
  assert.match(show(),/本轮检查还不完整/)
  assert.doesNotMatch(show(),/AI 推荐方案|B、B/)
})
