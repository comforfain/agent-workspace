import assert from 'node:assert/strict'
import test from 'node:test'
import { isModelDenied, modelDenialEvidence, modelDeniedMessage } from '../shared/model-access.ts'

const model = 'gpt-6.2-sol'
const message = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."
const error = {type:'invalid_request_error', message, code:'model_not_found', subreason:'model_not_in_accessible_catalog'}
const envelope = {type:'error', status:400, error}
const raw = JSON.stringify(envelope)

test('识别当前型号的账号拒绝，支持 CLI 包装和多次 JSON 编码，证据只保留安全字段', () => {
  for (const source of [envelope, raw, JSON.stringify(raw), error, message, {type:'error', message:raw},
    {type:'turn.failed', error:{message:raw}}, {type:'turn.failed', error:envelope}]) {
    assert.ok(isModelDenied(source, model))
    assert.ok(!isModelDenied(source, 'gpt-6.1-sol'))
  }
  const compact = modelDenialEvidence({...envelope, request_id:'do-not-copy', headers:{extra:'do-not-copy'}}, model)!
  assert.ok(isModelDenied(compact, model))
  assert.match(compact,/model_not_in_accessible_catalog/)
  assert.doesNotMatch(compact,/do-not-copy/)
  assert.match(modelDeniedMessage(model), /ChatGPT.*gpt-6\.2-sol.*换/)
})

test('拒绝将其他错误、额度不足、助手文本与另一个模型的错误归为账号拒绝', () => {
  const cycle: {error?: unknown} = {}
  cycle.error = cycle
  for (const source of [null, 429, cycle, [envelope], raw.slice(0,-1), 'assistant: ' + raw, '错误示例 ' + message,
    {type:'item.completed', item:{type:'agent_message', text:raw}}, {role:'assistant', message:raw},
    {kind:'assistant', message:raw}, {type:'error', message:'quota exceeded'}, {type:'error', status:429, message:raw},
    {...envelope, status:401}, {...envelope, statusCode:429}, {...error, type:'rate_limit_error'},
    {...error, code:'insufficient_quota'}, {...error, subreason:'unknown'}, {...error, model:'another-model'},
    {...error, message:'model not found'}, {...error, message:message.replace('6.2', '6x2')},
    {code:'model_not_found', subreason:'model_not_in_accessible_catalog'}, {message:'"'.repeat(33000)}]) {
    assert.equal(isModelDenied(source, model), false)
  }
  assert.equal(isModelDenied(message, ''), false)
  assert.equal(isModelDenied(message, 'gpt-6.2'), false)
})
