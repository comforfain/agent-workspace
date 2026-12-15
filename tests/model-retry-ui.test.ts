import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentInfo } from '../shared/agents.ts'
import type { PairRun } from '../shared/pair.ts'
import { loadComponent } from './render-component.ts'

const { AgentContext, PairPanel } = await loadComponent<typeof import('./model-retry-components.ts')>('tests/model-retry-components.ts')
const terra = 'gpt-6.1-terra'
const sol = 'gpt-6.1-sol'
const blocked = 'gpt-6.2-sol'
const untried = 'gpt-6.3-astra'
const agent: AgentInfo = {
  id:'codex', name:'Codex', installed:true, version:'fixture',
  defaultModel:{model:terra, reasoningEffort:'low'},
  models:[blocked, untried, terra, sol].map(model => ({model, efforts:['low','medium']})),
  capabilities:{readOnly:true, write:true, resume:true, streaming:true, cancellation:true, usage:true, interactiveApproval:false},
}

function denial(model: string) {
  return JSON.stringify({type:'error', status:400, error:{type:'invalid_request_error', code:'model_not_found',
    subreason:'model_not_in_accessible_catalog', message:"The '" + model + "' model is not supported when using Codex with a ChatGPT account."}})
}

const failed: PairRun = {
  id:'original', taskId:'demo', stage:'failed', startedAt:'2026-12-14T00:00:00Z', finishedAt:'2026-12-14T00:00:02Z',
  writer:{agentId:'codex', model:blocked, reasoningEffort:'low'},
  reviewer:{agentId:'codex', model:untried, reasoningEffort:'medium'},
  error:denial(blocked), rounds:[],
}

function render(pair: PairRun | null, config: AgentInfo = agent, disabled = false, continuation?: {choice:string; snapshotHash:string}) {
  const unexpected = () => assert.fail('显示任务不得启动、更新或跳转')
  return renderToStaticMarkup(createElement(AgentContext.Provider, {value:{agents:[config], defaultAgentId:config.id}},
    createElement(PairPanel, {pair, taskId:'demo', projectId:'project', workspace:'', disabled, continuation,
      refresh:unexpected, openTask:unexpected, onBusy:unexpected})))
}

test('A 未能启动时直接展示新搭档、原要求和额度说明，目录更新前也不再提供被拒型号', () => {
  const html = render(failed)
  assert.match(html, /A 没能开始修改，B 还没开始检查.*当前登录的 ChatGPT 账号用不了 gpt-6\.2-sol.*原来的要求和失败记录都在/)
  assert.doesNotMatch(html, /model_not_found|model_not_in_accessible_catalog|<option[^>]*value="gpt-6\.2-sol"/)
  assert.match(html, /A · 修改代码 模型"><option value="" selected="">工作台配置 · gpt-6\.1-terra · low/)
  assert.match(html, /B · 检查问题，不改文件 模型".*value="gpt-6\.1-sol" selected=""/)
  assert.match(html, /B · 检查问题，不改文件 推理档位".*<option selected="">low<\/option>/)
  assert.doesNotMatch(html, /value="gpt-6\.3-astra" selected=""|停止协作/)
  assert.match(html, /最多调用 AI 4 次.*<button type="button" class="primary" aria-describedby="pair-consent">确认换模型并重新开始/)
  assert.match(render(failed,agent,true), /disabled="">确认换模型并重新开始/)
})

test('换模型继续上一版时复用已有副本，不提示覆盖旧文件', () => {
  const html = render(failed, agent, false, {choice:'B',snapshotHash:'b'.repeat(64)})
  assert.match(html, /核对之前的副本.*接着改方案 B.*确认换模型并重新开始/)
  assert.doesNotMatch(html, /复制到新副本/)
})

test('工作台默认模型也被拒时不可用默认值启动，只有明确可选的新搭档才能开始', () => {
  const blockedDefault: AgentInfo = {...agent, defaultModel:{model:blocked}, unavailableModels:[blocked]}
  assert.match(render(null, blockedDefault), /默认模型不可用.*disabled="">确认并开始双人协作/)
  assert.match(render(failed, blockedDefault), /value="gpt-6\.1-terra" selected="".*value="gpt-6\.1-sol" selected=""/)
  assert.match(render(failed, {...blockedDefault, models:[]}), /暂时没有其他可选模型.*disabled="">确认换模型并重新开始/)
})

test('B 被拒、已经有成果、用户取消和其他错误不能触发换模型重启', () => {
  const rounds = [{summary:'保留 A 的修改', files:[], snapshotHash:'a'.repeat(64)}]
  const reviewed = render({...failed, rounds, error:denial(untried)})
  assert.match(reviewed, /用不了 gpt-6\.3-astra.*已保留之前的修改/)
  for (const html of [reviewed, render({...failed, rounds}), render({...failed, error:denial(untried)}),
    render({...failed, stage:'cancelled'}), render({...failed, error:'连接超时'})]) {
    assert.doesNotMatch(html, /确认换模型|确认并开始双人协作|model_not_found|<select/)
  }
})

test('重新开始后展示之前的失败记录，不让历史错误覆盖当前进度', () => {
  const html = render({...failed, id:'new', stage:'writing', writer:{...failed.writer, model:terra}, error:undefined,
    finishedAt:undefined, rejectedAttempts:[{...failed, error:failed.error!, finishedAt:failed.finishedAt!}]})
  assert.match(html, /A 正在修改.*停止协作.*之前没能启动的记录.*gpt-6\.2-sol/)
  assert.doesNotMatch(html, /确认换模型|model_not_found|<select/)
})
