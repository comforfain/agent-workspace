import assert from 'node:assert/strict'
import {test} from 'node:test'
import {Children, createElement, isValidElement, type ReactNode} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {AgentInfo, AgentSelection} from '../shared/agents.ts'
import {modelDeniedMessage} from '../shared/model-access.ts'
import type {PairRound, PairRun} from '../shared/pair.ts'
import {loadComponent} from './render-component.ts'

const {AgentContext, ResumeReview} = await loadComponent<typeof import('./model-retry-components.ts')>('tests/model-retry-components.ts')
const agent: AgentInfo = {
  id:'codex', name:'Codex', installed:true, version:'fixture', defaultModel:{model:'default',reasoningEffort:'low'},
  models:['default','prior','other','denied','old'].map(model => ({model,efforts:['low','medium']})),
  capabilities:{readOnly:true,write:false,cancellation:true,streaming:true,usage:true,resume:true,interactiveApproval:false},
}
const first: PairRound = {
  snapshotHash:'a'.repeat(64),summary:'private-summary',files:[{path:'private-file',patch:'private-code',status:'modified'}],
}
const pair: PairRun = {
  id:'run',taskId:'task',stage:'failed',startedAt:'2026-12-16T00:00:00Z',finishedAt:'2026-12-16T00:01:00Z',
  writer:{agentId:'writer-engine',model:'writer-model',reasoningEffort:'low'},
  reviewer:{agentId:'codex',model:'prior',reasoningEffort:'medium'},rounds:[first],error:'private-error',
}
type Props = Parameters<typeof ResumeReview>[0]
type Action = string | AgentSelection

// 在服务端渲染时依次触发确认卡和模型选择器的回调。只记录 start 的参数，不发请求。
function render(actions: Action[], options: {run?:PairRun; agent?:AgentInfo; afterOpen?:Partial<Props>} = {}) {
  let index = 0
  const calls:unknown[] = []
  function apply(node:ReactNode, action:Action) {
    Children.forEach(node, child => {
      if (!isValidElement<{children:ReactNode; onClick:()=>void; selection?:{change:(value:AgentSelection)=>void}}>(child)) return
      if (typeof action === 'string' && child.type === 'button' && child.props.children === action) {
        index++
        child.props.onClick()
      } else if (typeof action !== 'string' && child.props.selection) {
        index++
        child.props.selection.change(action)
      } else apply(child.props.children,action)
    })
  }
  function Steps() {
    const view = ResumeReview({pair:options.run ?? pair,disabled:false,busy:false,start:value => calls.push(value),
      ...(index ? options.afterOpen : {})})
    if (index < actions.length) apply(view,actions[index])
    return view
  }
  const html = renderToStaticMarkup(createElement(AgentContext.Provider,{
    value:{agents:[options.agent ?? agent],defaultAgentId:'codex'},
  },createElement(Steps)))
  assert.equal(index,actions.length,'必须找到实际可操作的入口')
  return {html,calls}
}

test('先展示继续检查，展开和取消都不调用助手，重新打开保留原来的 B 设置', () => {
  const closed = render([])
  assert.match(closed.html,/已保存 A 对 1 个文件的修改记录.*还没有 B 的检查意见.*先核对副本.*首轮修改.*不用 A 重做/)
  assert.match(closed.html,/先选模型.*确认后只调用 B 1 次.*会用 AI 额度.*继续检查/)
  assert.doesNotMatch(closed.html,/文件还在/)
  assert.doesNotMatch(closed.html,/select|确认让 B 检查|private-/)
  assert.deepEqual(closed.calls,[])
  const open = render(['继续检查'])
  assert.equal(open.html.match(/只调用 B 1 次/g)?.length,1)
  assert.match(open.html,/B · 只检查，不改文件.*prior" selected="".*selected="">medium/)
  assert.match(open.html,/原需求.*补充说明.*验收要求.*代码改动.*文件变了就不发送.*不会自动修复.*只调用 B 1 次.*账号额度.*确认让 B 检查/)
  assert.doesNotMatch(open.html,/writer-model|private-|A · 修改/)
  assert.deepEqual(open.calls,[])
  const cancel = ['继续检查',{agentId:'codex',model:'other'},'取消']
  assert.deepEqual(render(cancel),closed)
  assert.deepEqual(render([...cancel,'继续检查']),open)
})

test('只把修复版的编号和选好的 B 交给 start，删除的文件单独提示', () => {
  const amended:PairRound = {...first,snapshotHash:'b'.repeat(64),
    files:[...first.files,{path:'removed',patch:'',status:'deleted'}]}
  const run:PairRun = {...pair,rounds:[{...first,review:{verdict:'changes',summary:'修复',findings:[]}},amended]}
  const reviewer = {agentId:'codex',model:'other',reasoningEffort:'low'}
  const sent = render(['继续检查',reviewer,'确认让 B 检查'],{run})
  assert.match(sent.html,/已保存 A 对 2 个文件的修改记录.*删除了 1 个.*修复版/)
  assert.doesNotMatch(sent.html,/改好的 2 个文件还在|private-/)
  assert.deepEqual(sent.calls,[{runId:run.id,snapshotHash:amended.snapshotHash,reviewer,confirmReview:true}])
  assert.deepEqual(agent.defaultModel,{model:'default',reasoningEffort:'low'})
})

test('本轮、以往被拒的型号和账号不可用型号都会排除，默认也被拒时需用其他型号', () => {
  const run:PairRun = {...pair,reviewer:{...pair.reviewer!,model:'default'},error:modelDeniedMessage('default'),
    rejectedAttempts:[{id:'writer-attempt',writer:{...pair.reviewer!,model:'other'},reviewer:pair.reviewer,
      startedAt:pair.startedAt,finishedAt:pair.finishedAt!,error:modelDeniedMessage('other')}],
    reviewAttempts:[{id:'old-run',reviewer:{...pair.reviewer!,model:'old'},stage:'failed',error:modelDeniedMessage('old'),
      startedAt:pair.startedAt,finishedAt:pair.finishedAt!}]}
  const config = {...agent,unavailableModels:['denied']}
  const result = render(['继续检查','确认让 B 检查'],{run,agent:config})
  assert.doesNotMatch(result.html,/value="(?:old|default|denied|other)"/)
  assert.match(result.html,/默认模型不可用.*value="prior" selected=""/)
  assert.deepEqual(result.calls,[{runId:run.id,snapshotHash:first.snapshotHash,
    reviewer:{agentId:'codex',model:'prior'},confirmReview:true}])
  const blocked = render(['继续检查','确认让 B 检查'],{run,agent:{...config,models:[]}})
  assert.match(blocked.html,/暂时没有其他可选模型.*disabled="">确认让 B 检查/)
  assert.deepEqual(blocked.calls,[])
})

test('任务变化后重新确认，提交中、断开连接或失去只读能力时禁止提交', () => {
  for (const update of [{id:'new-run'},{rounds:[{...first,snapshotHash:'c'.repeat(64)}]}]) {
    const next = render(['继续检查'],{afterOpen:{pair:{...pair,...update}}})
    assert.doesNotMatch(next.html,/确认让 B 检查|<select/)
    assert.deepEqual(next.calls,[])
  }
  for (const options of [{afterOpen:{busy:true}},{afterOpen:{disabled:true}},
    {agent:{...agent,capabilities:{...agent.capabilities,readOnly:false}}}]) {
    const result = render(['继续检查'],options)
    assert.match(result.html,/disabled="">(?:确认让 B 检查|正在启动…)/)
    assert.deepEqual(render(['继续检查',options.afterOpen?.busy ? '正在启动…' : '确认让 B 检查'],options).calls,[])
  }
})
