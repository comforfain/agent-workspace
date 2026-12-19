import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Candidate, CandidateExecution, Competition } from '../server/competition-store.ts'
import type { AutomaticStatus } from '../shared/automatic.ts'
import type { WebIteration, WebVersions } from '../shared/web-versions.ts'
import { loadComponent } from './render-component.ts'

const {AutomaticProgress, ManualProgress, OptimizationLine, GenerationRecap, ProgressSync} =
  await loadComponent<typeof import('../web/task-progress.tsx')>('web/task-progress.tsx')
const startedAt = '2026-12-12T00:00:00Z'
const finishedAt = '2026-12-12T00:01:03Z'

function candidate(slot: string, status: CandidateExecution['status']): Candidate {
  const done = !['running', 'verifying', 'cancelling'].includes(status)
  return {
    id: 'candidate-' + slot, kind: slot === 'C' ? 'fusion' : 'implementation',
    slot, path: 'private-directory', branch: 'private-branch', executions: [{
      id: 'run-' + slot, slot, status, model: 'model-' + slot, reasoningEffort: 'low',
      startedAt, finishedAt: done ? finishedAt : null, nativeSessionId: null, usage: null,
      files: [], commands: [{command: 'private-command', exitCode: 0}],
      summary: '<b>最近进度</b>', error: null,
    }],
  }
}

function pair(): Competition {
  return {
    id: 'round', taskId: 'task', workflow: 'implementing', status: 'running', startedAt,
    finishedAt: null, model: 'round-default', reasoningEffort: null, handoffRevision: null,
    candidates: [candidate('A', 'succeeded'), candidate('B', 'running')], lanes: [],
  }
}

function render(competition: Competition, status: AutomaticStatus = {stage: 'implementing'}, unavailable = false) {
  return renderToStaticMarkup(createElement(AutomaticProgress, {
    taskId: 'task', status, competition, busy: false, unavailable, refresh() {},
    cancel() { assert.fail('读取执行进度不应停止任务') },
  }))
}

test('最近同步只使用成功读取的时间，长时间没收到动作只提示等待，不臆测卡住或失败', () => {
  const view = (syncedAt?:number, activityAt?:string) =>
    renderToStaticMarkup(createElement(ProgressSync,{syncedAt, activityAt}))
  const start = Date.parse(startedAt)
  assert.equal(view(undefined,startedAt),'')
  assert.equal(view(NaN,startedAt),'')
  for (const activityAt of [undefined, 'bad', new Date(start+200000).toISOString(), startedAt]) {
    const recent = view(start + 119999,activityAt)
    assert.match(recent,/最近同步.*dateTime="2026-12-12T00:01:59.999Z"/)
    assert.doesNotMatch(recent,/分钟|没收到|卡住|失败/)
  }
  const waiting = view(start+120000,startedAt)
  assert.match(waiting,/最近同步.*2 分钟.*新进展.*不用重复提交/)
  assert.doesNotMatch(waiting,/超时|失败|卡住|停止|<button|aria-live/)
})

test('自动协作有一版没完成时不再预告自动检查和点评，隐藏过期的执行步骤', () => {
  const record = pair()
  record.candidates[0] = candidate('A','failed')
  const props = {taskId:'task', competition:record, syncedAt:Date.parse(finishedAt),
    status:{stage:'implementing' as const,pipeline:true},busy:false,cancel(){}}
  const show = (extra = {}) => renderToStaticMarkup(createElement(AutomaticProgress,{...props,...extra}))
  assert.match(show(),/方案 A 未完成，B 仍在制作.*最近同步.*后续步骤将跳过.*跳过自动检查和点评.*未完成的原因/)
  assert.doesNotMatch(show(),/按需优化|比较三版|融合方案 C|AI 比较代码|试用控件/)
  for (const patch of [{stale:true},{unavailable:true},{status:{stage:'stopping'}}]) {
    assert.doesNotMatch(show(patch),/最近同步|跳过自动检查|仍在制作|方案 A 未完成/)
  }
  const offline = show({unavailable:true})
  assert.match(offline,/各版进度暂时无法更新.*自动重试/)
  assert.doesNotMatch(offline,/正在制作两版网页|查看执行步骤|aria-current|暂时不用操作/)
  const missing = show({unavailable:true,retrying:false})
  assert.match(missing,/核对这条任务是否仍可访问/)
  assert.doesNotMatch(missing,/自动重试|正在重新读取|继续制作/)
})

test('分开计算首条进展和已记录的活动，不拿整轮用时当成助手沉默的时间', () => {
  const record = pair()
  const b = record.candidates[1].executions[0]
  const view = (time:number) => renderToStaticMarkup(createElement(ManualProgress,
    {taskId:'task', competition:record, syncedAt:Date.parse(startedAt)+time}))
  assert.doesNotMatch(view(600000), /没看到这版的新进展|还没收到第一条进展/)
  b.commands = []
  b.summary = ''
  assert.doesNotMatch(view(119999),/还没收到第一条进展/)
  assert.match(view(120000),/方案 B.*已等 2 分钟，还没收到第一条进展/)
  b.status = 'verifying'
  assert.doesNotMatch(view(300000),/没看到这版的新进展|还没收到第一条进展/)
  b.status = 'running'
  record.status = 'cancelling'
  assert.doesNotMatch(view(300000),/没看到这版的新进展|还没收到第一条进展/)
})

test('修复或融合已失败时不预告继续执行，停止请求提交中不显示旧进展', () => {
  const record = pair()
  const b = candidate('B','succeeded')
  b.executions.push({...candidate('B','failed').executions[0],id:'failed-fix'})
  record.candidates[1] = b
  const failed = render(record,{stage:'repairing',repairSlots:['B']})
  assert.match(failed,/方案 B 修复未完成.*后续步骤将跳过.*不会再次修复/)
  assert.doesNotMatch(failed,/正在修复方案 B|复验页面|AI 比较代码/)
  record.candidates[1] = candidate('B','succeeded')
  record.candidates.push(candidate('C','failed'))
  const fusion = render(record,{stage:'fusing',pipeline:true})
  assert.match(fusion,/方案 C 融合未完成.*后续步骤将跳过/)
  assert.doesNotMatch(fusion,/正在把两版|比较三版|按需优化/)
  const stopping = renderToStaticMarkup(createElement(AutomaticProgress,{taskId:'task',competition:pair(),
    status:{stage:'implementing'},busy:true,syncedAt:Date.parse(finishedAt),cancel(){}}))
  assert.match(stopping,/正在请求停止.*disabled.*正在停止….*正在等工作台确认/)
  assert.doesNotMatch(stopping,/最近同步|仍在制作|暂时不用操作|aria-current|已停止/)
})

test('手动独立验收不承诺生成通知，取消、断开和回顾时不显示实时同步时间', () => {
  const record = pair()
  const syncedAt = Date.parse(finishedAt)
  const manual = (unavailable = false) => renderToStaticMarkup(createElement(ManualProgress,
    {taskId:'task', competition:record, syncedAt, unavailable}))
  assert.match(manual(),/最近同步.*右上角的通知/)
  assert.doesNotMatch(manual(true),/最近同步|右上角的通知/)
  record.status = 'cancelling'
  assert.doesNotMatch(manual(),/最近同步/)
  record.candidates[1] = candidate('B','succeeded')
  Object.assign(record,{status:'succeeded',finishedAt,workflow:'verifying'})
  assert.match(manual(),/正在本机检查各版结果.*最近同步.*本机检查结束后/)
  assert.doesNotMatch(manual(),/通知|两位助手各改一份副本/)
  assert.doesNotMatch(renderToStaticMarkup(createElement(GenerationRecap,{taskId:'task',competition:record})),/最近同步/)
})

test('一版先完成时显示各自的模型、最近说明和真实活动，生成与通过检查分别显示', () => {
  const record = pair()
  const b = record.candidates[1].executions[0]
  b.commands = Array(64).fill(b.commands[0])
  const html = render(record)
  assert.match(html, /方案 A 已生成，B 仍在制作/)
  assert.match(html, /方案 A.*model-A.*Codex · low.*用时 1 分 3 秒.*方案 B.*制作中.*model-B.*已记录最近 64 条命令/)
  assert.match(html, /已有操作记录.*<details class="live-note"><summary>查看工作记录<\/summary>.*已记录最近 64 条命令.*最近的模型说明.*&lt;b&gt;最近进度&lt;\/b&gt;/)
  assert.equal(html.match(/停止自动协作/g)?.length, 1)
  assert.equal(html.match(/没有记录到文件改动/g)?.length, 1)
  assert.doesNotMatch(html, /round-default|private-|<b>|检查通过|%|预计|<form/)
})

test('助手只上报了操作时，卡片保留进度，条数按需展开，不把执行记录当作成功', () => {
  const record = pair()
  const b = record.candidates[1].executions[0]
  b.commands = [{command:'private-command',exitCode:1}]
  b.summary = ''
  const html = render(record).split('aria-label="方案 B"')[1].split('</article>')[0]
  assert.match(html, /制作中.*model-B.*已有操作记录.*用时 .*<details class="live-note"><summary>查看工作记录<\/summary>.*已记录 1 条命令/)
  assert.equal(html.match(/<details/g)?.length, 1)
  assert.doesNotMatch(html.split('<details')[0], /命令|通过|成功|private-command/)
  assert.doesNotMatch(html, /最近的模型说明|private-command/)
  b.commands = []
  assert.match(render(record), /model-B.*等待助手发来进展/)
  assert.doesNotMatch(render(record).split('aria-label="方案 B"')[1].split('</article>')[0], /<details|没有记录到文件改动/)
})

test('运行中按最新完成的操作解释进度，不透露命令参数，也不把尝试运行测试说成通过', () => {
  const record = pair()
  const b = record.candidates[1].executions[0]
  b.commands.push({command:'node --test private-name',exitCode:1})
  const html = render(record)
  assert.match(html,/最近尝试运行测试 · 已记录 2 次操作/)
  assert.doesNotMatch(html,/private-name|node --test|测试通过|测试失败/)
  assert.doesNotMatch(render(record,{stage:'stopping'}),/最近尝试/)
  b.status = 'succeeded'
  b.finishedAt = finishedAt
  assert.doesNotMatch(render(record),/最近尝试/)
})

test('断开后隐去上次状态，恢复后重读，其他任务的模型和活动不会混入', () => {
  const record = pair()
  const html = render(record, {stage: 'implementing'}, true)
  assert.match(html, /停止自动协作.*暂时无法更新.*重新读取/)
  assert.doesNotMatch(html, /model-A|model-B|已生成|最近进度|用时|两版生成后/)
  assert.match(render(record), /model-A/)
  record.taskId = 'other'
  assert.doesNotMatch(render(record), /model-A|model-B|已生成|最近进度|用时/)
})

test('不同方案分别展示最近三段操作，完成后只作回顾，原命令和参数不会出现在卡片里', () => {
  const record = pair()
  const [a,b] = record.candidates.map(item => item.executions[0])
  a.commands = [{command:'npm run build',exitCode:1}]
  b.commands = ['cat private-token','rg private-name','rg private-email','git diff','node --test'].map(command=>({command,exitCode:0}))
  const html = render(record)
  assert.match(html,/操作回顾.*A 的操作记录.*构建项目.*操作顺序.*B 的操作记录.*搜索内容.*查看文件改动.*运行测试/)
  assert.doesNotMatch(html,/private-|node --test|npm run|测试通过|构建失败|阅读文件/)
  assert.equal(html.match(/搜索内容/g)?.length,1)
  assert.doesNotMatch(render(record,{stage:'implementing'},true),/操作回顾|操作顺序/)
})

test('任务连接失效期间只显示上次阶段，隐藏过时的计时和后续指引', () => {
  const html = renderToStaticMarkup(createElement(AutomaticProgress, {
    taskId: 'task', status: {stage: 'optimizing', pipeline: true}, competition: pair(),
    busy: false, stale: true, cancel() {}, optimization: 'stale-iteration',
  }))
  assert.match(html, /上次进度 · 优化推荐版.*停止自动协作.*恢复连接/)
  assert.doesNotMatch(html, /用时|stale-iteration|model-A|aria-current|查看执行步骤/)
})

test('修复过程不展示旧模型和旧活动，停止后按钮锁定并保留已完成项', () => {
  const record = pair()
  const repairing: AutomaticStatus = {stage: 'repairing', repairSlots: ['B']}
  assert.match(render(record, repairing), /准备修复/)
  assert.doesNotMatch(render(record, repairing), /model-B/)
  record.candidates[1].executions.push({...candidate('B', 'running').executions[0], id: 'fix', model: 'repair-model'})
  const html = render(record, repairing)
  assert.match(html,/aria-current="step">修复问题/)
  assert.match(html, /正在修复方案 B.*已生成.*修复中.*repair-model/)
  assert.doesNotMatch(html, /model-B/)
  const stopping = render(record, {stage: 'stopping'})
  assert.match(stopping, /disabled.*停止自动协作.*已生成.*正在停止/)
  assert.doesNotMatch(stopping, /查看执行步骤|aria-current|已停止/)
})

test('续跑保留本机复核标识，融合复验显示三版并区分本机操作', () => {
  const record = pair()
  record.candidates[0].executions.unshift({...candidate('A', 'failed').executions[0], id: 'timeout'})
  record.candidates[0].executions[1].recoveredFrom = 'timeout'
  record.candidates[1] = candidate('B', 'succeeded')
  record.candidates.push(candidate('C', 'verifying'))
  record.status = 'succeeded'
  const html = render(record, {stage: 'fusing', pipeline: true, resuming: 'pair'})
  assert.match(html, /正在复查融合后的三版网页.*本机复核通过.*未重新调用模型.*方案 C.*本机复验中.*model-C/)
  assert.equal(html.match(/用时 /g)?.length, 2)
  assert.equal(html.match(/最近的模型说明/g)?.length, 2)
  assert.doesNotMatch(html, /制作两版网页|已记录 1 条命令/)
})

test('手动任务只修一版时显示对应的助手和剩余次数', () => {
  const record = pair()
  const b = candidate('B', 'succeeded')
  b.executions.push({...candidate('B', 'running').executions[0], id:'fix-B'})
  record.candidates[1] = b
  const html = renderToStaticMarkup(createElement(ManualProgress, {taskId:'task', competition:record}))
  assert.match(html, /正在修复方案 B.*最后一轮.*再检查一次/)
  assert.doesNotMatch(html, /正在修复方案 A|B 仍在制作/)
})

test('手动停止等待回执时不再预告继续工作，回执拒绝后重新按实际进度显示', () => {
  const record = pair()
  const show = (requestingStop:boolean) => renderToStaticMarkup(createElement(ManualProgress, {
    taskId:'task',competition:record,requestingStop,syncedAt:Date.parse(finishedAt),
  }, createElement('button',{disabled:true},'正在停止…')))
  for (const fusion of [false,true]) {
    if (fusion) {
      record.candidates.push(candidate('C','running'))
      record.workflow = 'fusing'
    }
    const html = show(true)
    assert.match(html,/正在请求停止.*正在停止….*正在等工作台确认.*副本/)
    assert.doesNotMatch(html,/已经停止|已停止|仍在制作|两版的优点|最近同步|model-|右上角|暂时不用操作/)
    assert.match(show(false),fusion ? /把两版的优点/ : /B 仍在制作/)
  }
})

test('两版修复以各自最新记录为准，A 先完成时只提示 B 仍在修复', () => {
  const record = pair()
  const status:AutomaticStatus = {stage:'repairing',repairSlots:['A','B']}
  record.candidates[1] = candidate('B','succeeded')
  const view = () => render(record,status)
  assert.match(view(),/准备修复方案 A、B/)
  for (const [index,slot] of ['A','B'].entries()) {
    record.candidates[index].executions.push({...candidate(slot,'running').executions[0],id:'repair-'+slot})
  }
  assert.match(view(),/正在修复方案 A、B/)
  const [a,b] = record.candidates.map(item=>item.executions[1])
  Object.assign(a,{status:'succeeded',finishedAt})
  assert.match(view(),/方案 A 的修复版已生成，B 仍在修复/)
  assert.doesNotMatch(view(),/正在修复方案 A|修复通过/)
  Object.assign(b,{status:'succeeded',finishedAt})
  assert.match(view(),/修复版已生成，正在更新进度/)
  assert.doesNotMatch(view(),/仍在修复|正在修复方案/)
})

test('一版中断时先说另一版怎么办，手动最后一轮与自动跳过分开说明', () => {
  const record = pair()
  record.candidates[0] = candidate('A','failed')
  record.candidates[0].executions[0].error = 'ECONNRESET'
  const show = () => renderToStaticMarkup(createElement(ManualProgress,{taskId:'task',competition:record}))
  for (const html of [show(),render(record)]) {
    assert.match(html,/B 仍在制作.*暂时不用操作.*本轮结束|B 仍在制作.*暂时不用操作.*结束后/)
    assert.match(html,/暂时不用操作.*aria-label="方案 A".*助手没能连上服务/)
    assert.doesNotMatch(html,/等连接稳定后再开始/)
  }
  record.candidates[1].executions[0] = candidate('B','succeeded').executions[0]
  record.candidates[1].executions.push({...candidate('B','running').executions[0],id:'fix-B'})
  assert.match(show(),/方案 A 未完成，B 正在修复.*最后一轮.*再检查一次/)
  assert.doesNotMatch(show(),/后续步骤将跳过|仍在制作/)
})

test('手动任务沿用原有停止按钮，单路报错时不宣称两版完成', () => {
  const record = pair()
  record.candidates[0] = candidate('A', 'failed')
  record.candidates[0].executions[0].error = '执行超时'
  const html = renderToStaticMarkup(createElement(ManualProgress, {taskId: 'task', competition: record},
    createElement('button', {}, '停止并行实现')))
  assert.match(html, /方案 A 未完成.*停止并行实现.*执行失败.*这一步用时太久，已超时.*查看原因.*执行超时.*model-B/)
  assert.equal(html.match(/<button/g)?.length, 1)
  assert.doesNotMatch(html, /停止自动协作|两版已生成/)
})

test('模型不可用时直接提示账号限制，原始报错和模型说明共用一个折叠，未知错误不猜原因', () => {
  const record = pair()
  record.candidates[0] = candidate('A','failed')
  const a = record.candidates[0].executions[0]
  a.error = JSON.stringify({status:400, error:{message:"The 'model-A' model is not supported when using Codex with a ChatGPT account."}})
  const card = () => render(record).split('aria-label="方案 A"')[1].split('</article>')[0]
  const html = card()
  assert.match(html, /当前登录的 ChatGPT 账号用不了 model-A。.*<details class="live-note"><summary>查看原因和工作记录.*not supported.*最近的模型说明/)
  assert.equal(html.match(/<details/g)?.length, 1)
  assert.doesNotMatch(html.split('<details')[0], /not supported|最近进度/)
  a.error = '<i>其他错误</i>'
  assert.match(card(), /这一步没能完成.*<details.*&lt;i&gt;其他错误&lt;\/i&gt;/)
  assert.doesNotMatch(card().split('<details')[0], /ChatGPT|其他错误|超时/)
})

test('手动对比进度失联，停止操作仍在，隐藏旧记录并提示暂时无法同步', () => {
  const html = renderToStaticMarkup(createElement(ManualProgress, {taskId:'task', competition:pair(), unavailable:true},
    createElement('button', {}, '停止两位助手')))
  assert.match(html, /暂时无法更新执行进度.*停止两位助手.*重新读取成功后会自动更新/)
  assert.doesNotMatch(html, /model-A|model-B|用时|最后一轮|会有通知/)
})

test('并行时一版中断仍能看见另一版在工作，进入停止阶段不再承诺继续制作', () => {
  const record = pair()
  record.candidates[0] = candidate('A','interrupted')
  const manual = () => renderToStaticMarkup(createElement(ManualProgress, {taskId:'task',competition:record}))
  assert.match(manual(),/方案 A 未完成，B 仍在制作.*暂时不用操作.*本轮结束/s)
  assert.match(render(record),/方案 A 未完成，B 仍在制作.*暂时不用操作.*未完成的原因/s)
  record.status = 'cancelling'
  assert.match(manual(),/正在停止.*已生成的文件会保留/s)
  assert.doesNotMatch(manual(),/仍在制作|正在分别制作|暂时不用操作/)
  record.status = 'running'
  record.candidates[1] = candidate('B','cancelled')
  assert.match(manual(),/两版都没做完/)
})

test('网页修复只改出错的版本，复验覆盖两版，复核中不再称为制作中', () => {
  const record = pair()
  const b = record.candidates[1]
  b.executions.push({...candidate('B','succeeded').executions[0],id:'second-B'})
  const recheck = render(record,{stage:'rechecking',repairSlots:['B']})
  assert.match(recheck,/aria-current="step">复验两版/)
  assert.match(recheck,/正在复验方案 A、B.*暂时不用操作/s)
  assert.doesNotMatch(recheck,/正在复验方案 B|仅复验/)
  record.candidates[1] = candidate('B','verifying')
  const manual = renderToStaticMarkup(createElement(ManualProgress, {taskId:'task',competition:record}))
  assert.match(manual,/正在本机检查方案 B/)
  assert.doesNotMatch(manual,/B 仍在制作|AI 正在分别制作/)
  record.candidates[1].executions.unshift({...candidate('B','succeeded').executions[0],id:'first-B'})
  const verifying = renderToStaticMarkup(createElement(ManualProgress,{taskId:'task',competition:record}))
  assert.match(verifying,/正在本机检查方案 B/)
  assert.doesNotMatch(verifying,/正在修复方案 B|改完会再检查/)
})

test('完成后能回看两版和融合版的真实记录，缺记录、串任务或还在生成时不下结论', () => {
  const record = pair()
  const show = () => renderToStaticMarkup(createElement(GenerationRecap,{taskId:'task',competition:record}))
  assert.equal(show(),'')
  record.candidates[1] = candidate('B','succeeded')
  record.status = 'succeeded'
  record.finishedAt = finishedAt
  record.workflow = 'awaiting_verification'
  const html = show()
  assert.match(html,/A 已生成.*B 已生成.*查看生成记录.*model-A.*用时 1 分 3 秒.*model-B/s)
  assert.doesNotMatch(html,/已采用|检查通过|private-|<button|<form|正在制作/)
  record.candidates.push(candidate('C','verifying'))
  assert.equal(show(),'')
  record.candidates[2] = candidate('C','failed')
  assert.match(show(),/C 没做完.*model-C.*没能完成/s)
  record.taskId = 'another'
  assert.equal(show(),'')
  record.taskId = 'task'
  record.candidates[1].executions[0].slot = 'A'
  assert.equal(show(),'')
})

test('仅展示与推荐版匹配的首次自动优化，不混入手动版本', () => {
  const item: WebIteration = {
    id: 'new', number: 1, baseId: 'B', request: 'private-request', path: 'private-directory',
    status: 'verifying', model: 'optimize-model', reasoningEffort: 'low', startedAt, finishedAt: null, error: null,
  }
  const show = (fields: Partial<WebVersions>) => renderToStaticMarkup(createElement(OptimizationLine, {
    versions: {revision: 1, proposed: 'B', iterations: [item], ...fields},
  }))
  assert.match(show({}), /基于方案 B.*正在本机检查.*optimize-model · low.*用时/)
  assert.doesNotMatch(show({}), /private-/)
  for (const fields of [{proposed: 'A'}, {adopted: 'B'}, {iterations: []}, {iterations: [item, item]}]) {
    assert.equal(show(fields), '')
  }
})
