import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentInfo } from '../shared/agents.ts'
import type { PairRun } from '../shared/pair.ts'
import type { ChatModelPreferences } from '../web/chat-model-preferences.ts'
import { loadComponent } from './render-component.ts'

const { AgentContext, PairPanel, TeamModels, useTeam } = await loadComponent<typeof import('./model-retry-components.ts')>('tests/model-retry-components.ts')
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

const chatModels = {
  A: {agentId:agent.id, model:sol, reasoningEffort:'medium'},
  B: {agentId:agent.id, model:terra, reasoningEffort:'medium'},
}

function render(pair: PairRun | null, config: AgentInfo = agent, disabled = false, continuation?: {choice:string; snapshotHash:string}) {
  const unexpected = () => assert.fail('显示任务不得启动、更新或跳转')
  return renderToStaticMarkup(createElement(AgentContext.Provider, {value:{agents:[config], defaultAgentId:config.id}},
    createElement(PairPanel, {pair, taskId:'demo', projectId:'project', workspace:'', disabled, continuation,
      refresh:unexpected, openTask:unexpected, onBusy:unexpected})))
}

test('折叠时能看到双人分工、实际型号和档位，只有确认后才能调用，只有一个型号也能分工', () => {
  const html = render(null)
  const summary = html.match(/<details><summary>(.*?)<\/summary>/)?.[1] ?? ''
  assert.match(summary, /推荐搭配.*修改代码.*Codex gpt-6\.1-terra · low.*检查问题，不改文件.*Codex gpt-6\.1-sol · low.*调整模型/)
  assert.doesNotMatch(summary, /<select|执行引擎|推理档位/)
  assert.match(html, /不同的模型.*检查 A 的改动.*最多调用 AI 4 次.*确认并开始双人协作/)
  assert.doesNotMatch(html, /恢复推荐|换用推荐搭配/)
  assert.match(render(null, {...agent, models: []}), /同一型号.*B 只检查.*pair-consent">确认并开始双人协作/)
  assert.match(render(null, {...agent, models: [], defaultModel: null}), /无法确定具体型号/)
  assert.match(render(null, {...agent, capabilities: {...agent.capabilities, readOnly: false}}),
    /不能只读查看文件.*disabled="">确认并开始双人协作/)
})

test('各做一版默认不同型号，手选保留，失效时提醒，主动恢复才换回推荐', () => {
  function compare(options: Parameters<typeof useTeam>[1] = {}, restore = false) {
    function Form() {
      const team = useTeam('compare', options)
      // 用同一表单的第二次渲染核对恢复结果，不运行任务。
      if (restore && !team.recommended && team.plan) team.restore()
      return createElement(TeamModels, {team, busy: false})
    }
    const writer = {...agent, capabilities: {...agent.capabilities, readOnly: false}, unavailableModels: [blocked]}
    return renderToStaticMarkup(createElement(AgentContext.Provider,
      {value: {agents: [writer], defaultAgentId: agent.id}}, createElement(Form)))
  }
  const expected = compare()
  assert.match(expected, /推荐搭配.*制作第一版.*gpt-6\.1-terra.*制作第二版.*gpt-6\.1-sol.*不同的模型各做一版/)
  assert.doesNotMatch(expected, /gpt-6\.2-sol|需要调整|恢复推荐/)
  assert.match(compare({chatModels}), /制作第一版.*sol · medium.*制作第二版.*terra · medium.*A、B 沿用聊天里的设置/)
  assert.match(compare({chatModels:{B:chatModels.B}}), /制作第一版.*terra · low.*制作第二版.*terra · medium.*B 沿用聊天里的设置/)
  assert.equal(compare({chatModels}, true), expected)
  const same = {agentId: agent.id, model: terra, reasoningEffort: 'medium'}
  const chosen = {draft: {A: same, B: same}}
  assert.match(compare(chosen), /当前搭配.*terra · medium.*terra · medium.*同一型号.*恢复推荐/)
  assert.equal(compare({...chosen, chatModels}), compare(chosen))
  assert.equal(compare(chosen, true), expected)
  const invalid = {draft: {A: {...same, reasoningEffort: 'max'}, B: same}}
  assert.match(compare(invalid), /需要调整.*max · 已不可用.*模型或档位已不可用.*换用推荐搭配/)
  assert.equal(compare(invalid, true), expected)
})

test('双人和单人按角色带入聊天里选的模型，失效后要重新选，重试和接着改不受影响', () => {
  const unexpected = () => assert.fail('带入偏好不能启动任务')
  function show(models: ChatModelPreferences, solo = false, pair: PairRun | null = null, continuation?: {choice:string; snapshotHash:string}) {
    return renderToStaticMarkup(createElement(AgentContext.Provider,
      {value:{canStartSolo:true, agents:[agent],defaultAgentId:agent.id}},
      createElement(PairPanel,{chatModels:models, pair, solo, continuation, taskId:'task', projectId:'project',
        workspace:'', disabled:false, refresh:unexpected, openTask:unexpected})))
  }
  const both = show(chatModels)
  assert.match(both,/修改代码.*sol · medium.*检查问题，不改文件.*terra · medium.*A、B 沿用聊天里的设置.*恢复推荐/)
  assert.match(both,/aria-describedby="pair-consent">确认并开始双人协作/)
  assert.match(show(chatModels, true),/单人修改模型.*sol · medium.*A 沿用聊天里的设置.*solo-consent">确认并开始单人修改/)
  assert.equal(show({B:chatModels.B}, true),show({}, true))
  const invalid = {A:{...chatModels.A, reasoningEffort:'max'}}
  assert.match(show(invalid),/需要调整.*max · 已不可用.*换用推荐搭配.*disabled="">确认并开始双人协作/)
  assert.match(show(invalid,true),/需要调整.*换用推荐模型.*disabled="">确认并开始单人修改/)
  assert.match(show({B:{agentId:agent.id, model:'missing'}}),/需要调整.*missing · 已不可用.*disabled="">确认并开始双人协作/)
  assert.equal(show(chatModels,false,failed),show({},false,failed))
  const retry = {...failed, mode:'solo' as const, reviewer:null}
  assert.equal(show(chatModels,true,retry),show({},true,retry))
  const source = {choice:'A',snapshotHash:'a'.repeat(64)}
  assert.equal(show(chatModels,false,null,source),show({},false,null,source))
})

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

test('单人确认页只显示 A、一次用量和副本范围，断线不能启动，重试时保留原方式', () => {
  const unexpected = () => assert.fail('显示单人确认页不得启动任务')
  function show(canStartSolo:boolean, pair:PairRun|null = null) {
    return renderToStaticMarkup(createElement(AgentContext.Provider,
      {value:{canStartSolo,agents:[{...agent,capabilities:{...agent.capabilities,readOnly:false}}],defaultAgentId:agent.id}},
      createElement(PairPanel,{pair,solo:true,taskId:failed.taskId,projectId:'project',workspace:'',disabled:false,
        refresh:unexpected,openTask:unexpected})))
  }
  assert.match(show(true),/单人修改模型.*推荐模型.*terra · low.*最多调用 AI 1 次.*只改副本.*没有第二位助手复核.*solo-consent">确认并开始单人修改/)
  assert.doesNotMatch(show(true),/B · 检查问题|确认并开始双人协作|最多调用 AI 4 次/)
  assert.match(show(false),/disabled="">确认并开始单人修改/)
  const retry = show(true,{...failed,mode:'solo',reviewer:null})
  assert.match(retry,/上次没能开始修改.*仍然只调用一次.*确认换模型并单人重试/)
  const foreign = show(true,{...failed,taskId:'other',mode:'solo',reviewer:null})
  assert.match(foreign,/和当前任务对不上/)
  assert.doesNotMatch(foreign,/确认换模型|gpt-6\.2-sol|<button/)
  assert.doesNotMatch(retry,/B 还没开始检查|value="gpt-6\.2-sol"/)
})

test('工作台默认模型也被拒时不可用默认值启动，只有明确可选的新搭档才能开始', () => {
  const blockedDefault: AgentInfo = {...agent, defaultModel:{model:blocked}, unavailableModels:[blocked]}
  assert.match(render(null, blockedDefault), /默认模型不可用.*换用推荐搭配.*disabled="">确认并开始双人协作/)
  assert.match(render(failed, blockedDefault), /value="gpt-6\.1-terra" selected="".*value="gpt-6\.1-sol" selected=""/)
  assert.match(render(failed, {...blockedDefault, models:[]}), /暂时没有其他可选模型.*disabled="">确认换模型并重新开始/)
})

test('B 被拒、已经有成果、用户取消和其他错误不能触发换模型重启', () => {
  const rounds = [{summary:'保留 A 的修改', files:[], snapshotHash:'a'.repeat(64)}]
  const reviewed = render({...failed, rounds, error:denial(untried)})
  assert.match(reviewed, /用不了 gpt-6\.3-astra.*保留了 1 轮修改记录.*核对 A 的副本/)
  for (const html of [reviewed, render({...failed, rounds}), render({...failed, error:denial(untried)}),
    render({...failed, stage:'cancelled'}), render({...failed, error:'连接超时'})]) {
    assert.doesNotMatch(html, /确认换模型|确认并开始双人协作|model_not_found|<select/)
  }
})

test('重新开始后展示之前的失败记录，不让历史错误覆盖当前进度', () => {
  const html = render({...failed, id:'new', stage:'writing', writer:{...failed.writer, model:terra}, error:undefined,
    finishedAt:undefined, rejectedAttempts:[{...failed, error:failed.error!, finishedAt:failed.finishedAt!}]})
  assert.match(html, /A 正在修改.*停止协作.*之前没能启动的记录.*gpt-6\.2-sol/)
  assert.match(html, /保留这个标签页.*右上角的通知/)
  assert.doesNotMatch(html, /确认换模型|model_not_found|<select/)
})
