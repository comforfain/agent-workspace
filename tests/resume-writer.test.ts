import assert from 'node:assert/strict'
import {test} from 'node:test'
import {Children, createElement, isValidElement, type ReactNode} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {AgentInfo, AgentSelection} from '../shared/agents.ts'
import type {PairRun, WriterDraft} from '../shared/pair.ts'
import {modelDeniedMessage} from '../shared/model-access.ts'
import {loadComponent} from './render-component.ts'

const {AgentContext, ResumeWriter, WriterConfirmation, readWriterDraft} =
  await loadComponent<typeof import('./model-retry-components.ts')>('tests/model-retry-components.ts')
const agent: AgentInfo = {
  id:'codex', name:'Codex', installed:true, version:'fixture', defaultModel:{model:'default',reasoningEffort:'low'},
  models:['default','writer','reviewer','other','denied'].map(model => ({model,efforts:['low','medium']})),
  capabilities:{readOnly:true,write:true,cancellation:true,streaming:true,usage:true,resume:true,interactiveApproval:false},
}
const pair: PairRun = {
  id:'run',taskId:'task/id',stage:'interrupted',startedAt:'2026-12-16T00:00:00Z',finishedAt:'2026-12-16T00:01:00Z',
  writer:{agentId:'codex',model:'writer',reasoningEffort:'medium'},
  reviewer:{agentId:'codex',model:'reviewer',reasoningEffort:'low'},rounds:[],error:'private-error',
}
const draft: WriterDraft = {
  runId:'run',snapshotHash:'d'.repeat(64),files:[
    {path:'one<test>.tsx',status:'modified',patch:'+<script>example</script>',truncated:true},
    {path:'two.css',status:'deleted',patch:'-body {}'},
  ],
}

type Choice = {slot:'A'|'B'; value:AgentSelection}
type Step = string | Choice
type Options = Partial<Parameters<typeof WriterConfirmation>[0]> & {agent?:AgentInfo; initial?:boolean}

// 在同一轮渲染里依次触发选择器和按钮，将请求拦在 start 之前。
function render(steps:Step[], options:Options = {}) {
  const {agent:config = agent,initial,draft:current = draft,...overrides} = options
  const calls:unknown[] = []
  const pending:Promise<void>[] = []
  let index = 0
  function apply(node:ReactNode, action:Step) {
    Children.forEach(node, child => {
      if (!isValidElement<{children:ReactNode;onClick:()=>void|Promise<void>;slot?:string;
        selection?:{change:(value:AgentSelection)=>void}}>(child)) return
      if (typeof action === 'string' && child.type === 'button' && child.props.children === action) {
        index++
        const request = child.props.onClick()
        if (request) pending.push(request)
      } else if (typeof action !== 'string' && child.props.slot === action.slot && child.props.selection) {
        index++
        child.props.selection.change(action.value)
      } else apply(child.props.children,action)
    })
  }
  function Steps() {
    const props = {pair,busy:false,disabled:false,start:(value:unknown)=>calls.push(value),...overrides}
    const view = initial ? ResumeWriter(props) : WriterConfirmation({...props,draft:current})
    if (index < steps.length) apply(view,steps[index])
    return view
  }
  const html = renderToStaticMarkup(createElement(AgentContext.Provider,{
    value:{agents:[config],defaultAgentId:config.id},
  },createElement(Steps)))
  assert.equal(index,steps.length,'应能找到每个指定的按钮或模型选择器')
  return {html,calls,pending}
}

test('点查看只读取指定任务的副本，取消会中止读取，初次进入和断线时不会发起请求', async t => {
  const request = t.mock.method(globalThis,'fetch',async () => Response.json({draft}))
  const view = '查看未完成的改动'
  const closed = render([],{initial:true})
  assert.match(closed.html,/还没有保存修改记录.*可能只在 A 的副本里.*不用 AI 额度.*确认继续修改后才会用账号额度.*调用 A 1 次.*B 最多检查 1 次.*查看未完成的改动/)
  assert.doesNotMatch(closed.html,/确认让 A|<select|private-error/)
  assert.match(render([view],{initial:true,disabled:true}).html,/disabled="">查看未完成的改动/)
  assert.equal(request.mock.callCount(),0)
  const cancelled = render([view,'取消'],{initial:true})
  assert.equal(cancelled.html,closed.html)
  assert.deepEqual(cancelled.calls,[])
  await Promise.all(cancelled.pending)
  assert.equal(request.mock.callCount(),1)
  const [url,init] = request.mock.calls[0].arguments
  assert.equal(url,'/api/tasks/task%2Fid/pair/writer-draft')
  assert.equal(init?.method,'POST')
  assert.deepEqual(JSON.parse(String(init?.body)),{runId:pair.id})
  assert.equal(init?.signal?.aborted,true)
})

test('单人续改与双人修复在查看前交代不同的已有记录和用量，文件没变不承诺能恢复首轮', () => {
  const solo = render([],{initial:true,pair:{...pair,mode:'solo',reviewer:null}})
  assert.match(solo.html,/还没有保存修改记录.*不用 AI 额度.*只调用 A 1 次/)
  assert.doesNotMatch(solo.html,/调用 B|B 最多|首轮检查已完成/)
  const interrupted = {...pair,rounds:[{summary:'首轮',snapshotHash:'f'.repeat(64),files:draft.files}]}
  const repair = render([],{initial:true,pair:interrupted})
  assert.match(repair.html,/首轮检查已完成，已记录 2 个文件的改动.*修复可能只在 A 的副本里.*确认继续修复.*调用 A 1 次.*B 最多检查 1 次/)
  const empty = render([],{pair:interrupted,draft:{...draft,files:[]}})
  assert.match(empty.html,/没有发现文件改动.*不会自动还原首轮文件.*确认让 A 接着修复首轮问题/)
  assert.doesNotMatch(empty.html,/按原需求重新做|备份上面/)
  for (const result of [solo,repair,empty]) assert.deepEqual(result.calls,[])
})

test('任务编号、版本或文件不完整时不给确认，读取失败可重查，不泄漏错误内容', async t => {
  const request = t.mock.method(globalThis,'fetch',async () => Response.json({message:'private-error'},{status:409}))
  const read = () => readWriterDraft(pair,new AbortController().signal)
  const failed = await read()
  assert.equal(failed.state,'error')
  assert.doesNotMatch(failed.message,/private-error/)
  for (const invalid of [{runId:'different'},{snapshotHash:'bad'},{snapshotHash:[draft.snapshotHash]},
    {files:null},{files:[{path:'x',patch:'',status:'other'}]},{files:[{path:'x',status:'deleted'}]}]) {
    request.mock.mockImplementation(async () => Response.json({draft:{...draft,...invalid}}))
    assert.equal((await read()).state,'error')
  }
  request.mock.mockImplementation(async () => Response.json({draft}))
  assert.deepEqual(await read(),{state:'ready',draft})
  assert.equal(render([],{draft:{...draft,runId:'old'}}).html,'')
})

test('只展示逐字匹配的本机错误，附带路径等额外信息的响应一律不原样显示', async t => {
  const request = t.mock.method(globalThis,'fetch',async () => Response.json({}, {status:409}))
  async function issue(message:string) {
    request.mock.mockImplementation(async () => Response.json({error:{message}},{status:409}))
    const response = await readWriterDraft(pair,new AbortController().signal)
    assert.equal(response.state,'error')
    return response.message
  }
  for (const message of [
    'A 的副本里有已暂存的改动，请先核对。工作台没有改动文件。',
    '这些改动里可能有私密信息或不适合备份的文件。请先检查 A 的副本。',
    '原来的检查意见和修改记录对不上，暂时不能接着改。',
    '项目版本已变化，请重新创建任务。',
  ]) {
    assert.equal(await issue(message),message)
    assert.match(await issue(message + ' private-path'),/^暂时读不到任务副本/)
  }
  assert.match(await issue('变更超出 AI 评审范围，请缩小任务或手动审查。'),/改动太多或文件太大/)
  assert.match(await issue('生成快照期间候选文件发生变化，请重新检查。'),/文件发生了变化/)
})

test('双人保留 A、B 的型号和档位，清单标明删除和省略，确认仅发送本版编号与两人的选择', () => {
  const opened = render([])
  assert.deepEqual(opened.calls,[])
  assert.match(opened.html,/2 个文件.*删除了 1 个.*手动改过.*one&lt;test&gt;\.tsx.*&lt;script&gt;.*部分改动.*two\.css/s)
  assert.doesNotMatch(opened.html,/<script>|private-error/)
  assert.match(opened.html,/A · 修改副本.*value="writer" selected="".*selected="">medium.*B · 只检查.*value="reviewer" selected="".*selected="">low/s)
  assert.match(opened.html,/先备份.*原需求.*验收要求.*副本里的文件.*调用 A 1 次.*B 最多检查 1 次.*不会再自动修复/s)
  const writer = {agentId:'codex',model:'other',reasoningEffort:'low'}
  const reviewer = {agentId:'codex',model:'writer',reasoningEffort:'medium'}
  const sent = render([{slot:'B',value:reviewer},{slot:'A',value:writer},'确认让 A 接着修改'])
  assert.deepEqual(sent.calls,[{runId:pair.id,snapshotHash:draft.snapshotHash,writer,reviewer,confirmWrite:true,confirmReview:true}])
})

test('单人没有改动时说清楚要重新做，确认只调用 A，检查助手不可用也不影响单人', () => {
  const solo = {...pair,mode:'solo' as const,reviewer:null}
  const result = render(['确认让 A 按原需求重新做'],{pair:solo,draft:{...draft,files:[]},
    agent:{...agent,capabilities:{...agent.capabilities,readOnly:false}}})
  assert.match(result.html,/没有发现文件改动.*按原需求重新做.*只调用 A 1 次/s)
  assert.doesNotMatch(result.html,/B ·|调用 B|备份上面|首轮问题/)
  assert.deepEqual(result.calls,[{runId:pair.id,snapshotHash:draft.snapshotHash,writer:pair.writer,confirmWrite:true}])
})

test('继续首轮修复时使用刚查看的版本，当前拒绝过和目录不可用的型号都不再提供', () => {
  const run:PairRun = {...pair,stage:'failed',error:modelDeniedMessage('writer'),rounds:[{
    snapshotHash:'e'.repeat(64),summary:'first',files:draft.files,review:{verdict:'changes',summary:'请修复',findings:[]},
  }]}
  const result = render(['确认让 A 接着修复首轮问题'],{pair:run,agent:{...agent,unavailableModels:['denied']}})
  assert.match(result.html,/根据首轮检查发现的问题接着修复/)
  assert.doesNotMatch(result.html,/value="(?:writer|denied)"/)
  assert.deepEqual(result.calls,[{runId:pair.id,snapshotHash:draft.snapshotHash,writer:{agentId:'codex'},
    reviewer:pair.reviewer,confirmWrite:true,confirmReview:true}])
})

test('提交中、断线、任一助手能力不够或选项失效时不能继续', () => {
  for (const options of [{busy:true},{disabled:true},{agent:{...agent,capabilities:{...agent.capabilities,write:false}}},
    {agent:{...agent,capabilities:{...agent.capabilities,readOnly:false}}}]) {
    const result = render([options.busy ? '正在启动…' : '确认让 A 接着修改'],options)
    assert.match(result.html,/<button[^>]*disabled=""[^>]*>(?:确认让 A 接着修改|正在启动…)/)
    assert.deepEqual(result.calls,[])
  }
  const invalid = render([{slot:'B',value:{agentId:'codex',model:'missing'}},'确认让 A 接着修改'])
  assert.deepEqual(invalid.calls,[])
})
