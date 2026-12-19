import assert from 'node:assert/strict'
import {test} from 'node:test'
import type {Candidate, CandidateExecution, Competition} from '../server/competition-store.ts'
import {issueMessage, laneStates} from '../web/lane-state.ts'
import {modelDeniedMessage} from '../shared/model-access.ts'

function candidate(slot: string, status: CandidateExecution['status'] = 'succeeded'): Candidate {
  const finished = !['running', 'verifying', 'cancelling'].includes(status)
  return {
    id: 'candidate-' + slot, slot, kind: slot === 'C' ? 'fusion' : 'implementation', path: slot, branch: slot,
    executions: [{
      id: 'run-' + slot, slot, model: 'model-' + slot, reasoningEffort: 'low', status,
      startedAt: '2026-12-12T00:00:00Z', finishedAt: finished ? '2026-12-12T00:01:00Z' : null,
      nativeSessionId: null, summary: '', error: null, files: [], commands: [], usage: null,
    }],
  }
}

function round(...candidates: Candidate[]): Competition {
  return {
    id: 'round', taskId: 'task', candidates, lanes: [], status: 'running', startedAt: '2026-12-12T00:00:00Z',
    finishedAt: null, model: 'unused', reasoningEffort: null, handoffRevision: null,
  }
}

test('直接解释终端、网络、登录、额度和频率限制，不带出原始应答、地址或诊断信息', () => {
  const failed = candidate('A','failed').executions[0]
  const cases: [string,RegExp][] = [
    ['Codex Windows 写入沙盒未就绪，本轮未启动。secret\nCryptUnprotectData failed: 2148073483', /Windows.*终端.*账号/],
    ['CryptUnprotectData failed: 2148073483', /Windows.*终端/],
    ['Codex Windows 只读沙盒未就绪，未调用模型。secret', /Windows.*运行环境.*没有启动/],
    ['getaddrinfo ENOTFOUND secret.example', /检查网络/],
    ['error sending request for url (https://secret.example)', /检查网络/],
    ['Your access token could not be refreshed because secret', /登录状态/],
    ["You've hit your usage limit. See secret", /可用额度不足/],
    [JSON.stringify({type:'turn.failed',error:{status:401,error:{code:'token_expired',message:'secret'}}}), /登录状态/],
    [JSON.stringify({status:401,error:{code:'invalid_api_key',message:'secret'}}), /检查.*密钥/],
    [JSON.stringify({status:'429',error:{type:'usage_limit_reached',details:'secret'}}), /可用额度不足/],
    [JSON.stringify({status:429,error:{code:'insufficient_quota',message:'secret'}}), /可用额度不足/],
    [JSON.stringify({status:429,error:{code:'rate_limit_exceeded',message:'secret'}}), /请求太多/],
    [modelDeniedMessage('model-A'), /用不了 model-A.*换一个模型/],
    ['Codex 已返回结果，但进程在 30 秒内未正常退出。', /已回复.*退出.*核对/],
  ]
  for (const [error,expected] of cases) {
    const note = issueMessage({...failed,error})
    assert.match(note,expected)
    assert.doesNotMatch(note,/secret|2148073483|CryptUnprotectData|https?:|自动重试/)
  }
})

test('不从别的模型、助手回复、矛盾的服务状态和不明原因的 429 猜测失败原因', () => {
  const failed = candidate('A','failed').executions[0]
  for (const error of [
    modelDeniedMessage('model-B'), '助手说 CryptUnprotectData failed: 2148073483', 'secret 429 quota exceeded',
    '{"status":429}', '{"status":401,"error":{"code":"insufficient_quota"}}',
    '{"status":429,"error":{"statusCode":401,"code":"token_expired"}}',
    '{"type":"authentication_error","code":"rate_limit_exceeded"}',
    '{"role":"assistant","error":{"code":"usage_limit_reached"}}',
    '{"type":"item.completed","error":{"code":"insufficient_quota"}}',
    '{"status":{"toString":false},"error":{"code":"insufficient_quota"}}',
    '{"message":"secret","payload":{"code":"invalid_api_key"}}', '{"error":{"code":"token_expired"',
  ]) assert.equal(issueMessage({...failed,error}),'这一步没能完成，可以展开看原因。')
  assert.match(issueMessage({...failed,status:'interrupted',error:'read ECONNRESET'}), /中途停了/)
})

test('两路始终按 A、B 排列，缺结果和准备阶段不会显示已完成的旧执行', () => {
  const record = round(candidate('B', 'running'), candidate('A'))
  const active = laneStates('task', record, {stage: 'implementing'})
  assert.deepEqual(active.map(item => [item.slot, item.state, item.execution?.model]), [
    ['A', 'done', 'model-A'], ['B', 'active', 'model-B'],
  ])
  assert.equal(active[1].execution, record.candidates[0].executions[0])
  for (const lanes of [laneStates('task', null), laneStates('task', record, {stage: 'preparing'}),
    laneStates('other', record), laneStates('task', undefined, {stage: 'implementing'})]) {
    assert.deepEqual(lanes.map(item => item.slot), ['A', 'B'])
    assert.ok(lanes.every(item => item.state === 'waiting' && !item.execution))
  }
  assert.equal(laneStates('task', record, {stage: 'checking'})[1].execution, undefined)
})

test('拒绝串槽、重复、缺失或与当前执行编号不一致的记录', () => {
  const a = candidate('A')
  const original = a.executions[0]
  for (const record of [round({...a, kind: 'fusion'}), round(a, candidate('A')), round({...a, executions: []}),
    round({...a, executions: [{...original, slot: 'B'}]}), round(a, {...candidate('B'), id: a.id}),
    {...round(a), lanes: [{...original, id: 'other', status: 'succeeded' as const}]},
    round({...a, executions: [{...original, recoveredFrom: 'missing'}]})]) {
    assert.deepEqual(laneStates('task', record)[0], {slot: 'A', state: 'waiting', label: '等待执行记录'})
  }
})

test('仅修复指定方案，等待落盘时隐藏首轮，修复后仍不声称验收通过', () => {
  const b = candidate('B')
  const record = round(candidate('A'), b)
  const progress = () => laneStates('task', record, {stage: 'repairing', repairSlots: ['B']})
  assert.equal(progress()[0].state, 'done')
  assert.deepEqual(progress()[1], {slot: 'B', state: 'waiting', label: '准备修复'})
  const repair = {...candidate('B', 'running').executions[0], id: 'repair-b'}
  b.executions.push(repair)
  assert.equal(progress()[1].label, '修复中')
  assert.equal(progress()[1].execution?.id, 'repair-b')
  repair.status = 'succeeded'
  repair.finishedAt = '2026-12-12T00:02:00Z'
  const after = laneStates('task', record, {stage: 'rechecking', repairSlots: ['B']})
  assert.deepEqual(after.map(item => item.label), ['已生成', '修复版已生成'])
})

test('续跑复核时不呈现原失败为新失败，本机复核通过不计为修复', () => {
  for (const resuming of ['pair', 'fusion'] as const) {
    const original = candidate(resuming === 'pair' ? 'A' : 'C', 'failed')
    const record = round(original, candidate('B'))
    const checking = laneStates('task', record, {stage: 'checking', resuming}).at(resuming === 'pair' ? 0 : 2)
    assert.equal(checking?.label, '本机复核中')
    assert.equal(checking?.execution, undefined)
    original.executions.push({...candidate(original.slot).executions[0], id: 'recovery', recoveredFrom: original.executions[0].id})
    const verified = laneStates('task', record, {stage: resuming === 'pair' ? 'advising' : 'recommending', resuming})
      .find(item => item.slot === original.slot)
    assert.equal(verified?.label, '本机复核通过')
    assert.equal(verified?.execution?.id, 'recovery')
  }
})

test('C 在融合阶段占位，独立于 A/B 的终态展示执行与复验，手动入口也支持三路', () => {
  for (const stage of ['fusing', 'recommending', 'optimizing'] as const) {
    assert.equal(laneStates('task', null, {stage})[2].state, 'waiting')
  }
  const c = candidate('C', 'verifying')
  const record = round(candidate('A'), c, candidate('B'))
  record.status = 'succeeded'
  assert.deepEqual(laneStates('task', record, {stage: 'fusing'}).map(item => item.label), ['已生成', '已生成', '本机复验中'])
  assert.equal(laneStates('task', record)[2].execution, c.executions[0])
  c.executions[0].status = 'running'
  assert.equal(laneStates('task', record)[2].label, '融合中')
  record.fusion = {...c.executions[0], slot: 'C', path: c.path, branch: c.branch, keepA: '', keepB: '',
    sourceHashes: {A: 'a', B: 'b'}, kind: 'verified', baseRunId: 'run', suiteHash: 'suite'}
  assert.equal(laneStates('task', record)[2].label, '融合中')
  assert.equal(laneStates('task', record, {stage: 'fusing'})[2].execution, undefined)
  record.fusion.id = 'other-fusion'
  assert.equal(laneStates('task', record)[2].execution, undefined)
  assert.equal(laneStates('task', record, {stage: 'implementing'}).length, 2)
  assert.equal(laneStates('other', record).length, 2)
})

test('停止只影响仍在执行的方案，保留真实的失败、中断与取消状态', () => {
  const record = round(candidate('A', 'running'), candidate('B', 'failed'))
  assert.deepEqual(laneStates('task', record, {stage: 'stopping'}).map(item => item.state), ['stopping', 'issue'])
  record.status = 'cancelling'
  assert.equal(laneStates('task', record)[0].state, 'stopping')
  const ended = round(candidate('A', 'cancelled'), candidate('B', 'interrupted'))
  assert.deepEqual(laneStates('task', ended).map(item => item.state), ['stopped', 'issue'])
})
