import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkVersion, type LocalReport} from '../shared/local-checks.ts'
import type {PageTestState} from '../shared/page-tests.ts'
import type {ProjectTestState} from '../shared/project-tests.ts'
import {resultVerdict, type VerdictInput} from '../web/result-verdict.ts'

const snapshotHash = 'a'.repeat(64)
const checkedAt = '2026-12-15T01:00:00Z'
const check = {id:'jobs-search', file:'index.html', label:'搜索任务', status:'pass' as const, detail:'能找到任务'}
const local: LocalReport = {slot:'A', snapshotHash, checkedAt, version:checkVersion, checks:[check]}
const inventory = {status:'complete' as const, missingCount:0, samples:[]}
const missing = {...inventory, status:'missing' as const, missingCount:2}
const pyReport = {checkedAt, total:128, files:13, failed:0, skipped:0}
const python: ProjectTestState = {status:'done', snapshotHash, extra:2, report:pyReport}
const pageReport = {checkedAt, progress:'pass' as const, staleList:'pass' as const}
const page: PageTestState = {status:'done', snapshotHash, report:pageReport}
const verdict = (patch: Partial<VerdictInput> = {}) => resultVerdict({slot:'A', hash:snapshotHash, local, inventory, ...patch})

test('当前版本确实试过功能才给正面结论，采用后不为后续改动背书', () => {
  for (const input of [{}, {inventory:missing, python}, {page}, {inventory:missing, python, page, review:'pass' as const}]) {
    const value = verdict(input)
    assert.equal(value.tone, 'ok')
    assert.match(value.headline, /试过的功能/)
    assert.deepEqual(value.repair, [])
    assert.doesNotMatch(value.headline + value.detail, /整个项目|全部通过|放心使用/)
  }
  assert.match(verdict({applied:true}).detail, /当时采用/)
  assert.match(verdict({local:{...local, checks:[{...check, id:'html'}]}}).headline, /文件检查/)
  assert.match(verdict({local:undefined}).headline, /还没有/)
  assert.equal(verdict({local:{...local, checks:[]}}).tone, 'neutral')
})

test('试用有问题就收起通过建议，不改自动报告，不冒充自动检查失败', () => {
  const value = verdict({trialIssue:true})
  assert.equal(value.tone,'warn')
  assert.match(value.headline,/试用/)
  assert.deepEqual(value.repair,[])
  assert.equal(value.detail.includes('检查没通过'),false)
  assert.equal(verdict({trialIssue:false}).tone,'ok')
  const failed = verdict({trialIssue:true,local:{...local,checks:[{...check,status:'fail'}]}})
  assert.match(failed.headline,/搜索任务.*没通过/)
  assert.equal(verdict({trialIssue:true,review:'changes'}).repair.length,1)
})

test('切换方案、版本或检查规则后不能沿用旧报告和旧修复要求', () => {
  const inputs: Partial<VerdictInput>[] = [
    {slot:'B'}, {hash:'stale'}, {local:{...local, version:checkVersion-1}},
    {page:{...page, snapshotHash:'old', report:{...pageReport, progress:'fail'}}},
    {python:{...python, snapshotHash:'old', report:{...pyReport, failed:3}}},
    {page:{status:'stale'}}, {python:{status:'stale'}},
  ]
  for (const input of inputs) {
    const result = verdict(input)
    assert.equal(result.tone, 'warn')
    assert.deepEqual(result.repair, [])
    assert.match(result.headline, /对不上/)
  }
})

test('旧记录的日期、字段或文件清单无效时不采信通过或失败结论', () => {
  const inputs: Partial<VerdictInput>[] = [
    {local:{...local, checkedAt:'bad'}},
    {local:{...local, checkedAt:'bad', checks:[{...check, status:'fail', label:'过期问题'}]}},
    {local:{...local, checks:[{...check, detail:undefined}]} as unknown as LocalReport},
    {local:{...local, checks:[null]} as unknown as LocalReport},
    {inventory:{...inventory, missingCount:2}},
    {inventory:{...missing, missingCount:0}},
    {inventory:{...inventory, samples:[false]} as unknown as VerdictInput['inventory']},
  ]
  for (const input of inputs) {
    const result = verdict(input)
    assert.equal(result.tone, 'warn', JSON.stringify(input))
    assert.doesNotMatch(result.headline, /过期问题/)
    assert.deepEqual(result.repair, [])
  }
})

test('补测清单不匹配时不生成该项的修复要求，其他同版检查失败仍然保留', () => {
  const old = {...python, extra:1, report:{...pyReport, failed:2}}
  for (const current of [missing, undefined, {...missing, status:'unknown' as const, missingCount:1}]) {
    const result = verdict({inventory:current, python:old})
    assert.notEqual(result.tone, 'ok')
    assert.deepEqual(result.repair, [])
    assert.doesNotMatch(result.headline, /Python 补测发现问题/)
  }
  assert.match(verdict({inventory:missing, python:old}).headline, /清单对不上/)
  const failed = {...local, checks:[{...check, status:'fail' as const}]}
  const js = {...page, report:{...pageReport, progress:'fail' as const}}
  for (const incorrect of [old, {...python, snapshotHash:'old', report:old.report}]) {
    const result = verdict({inventory:missing, local:failed, python:incorrect, page:js, review:'changes'})
    assert.match(result.headline, /搜索任务/)
    assert.equal(result.repair.length, 2)
    assert.match(result.repair.join(''), /任务进度.*B/)
    assert.doesNotMatch(result.repair.join(''), /Python/)
  }
  const other = verdict({inventory:missing, python:{...python, report:old.report}, page:{status:'stale'}})
  assert.match(other.headline, /Python 补测发现问题/)
  assert.equal(other.repair.length, 1)
})

test('修复草稿同时列出两种网页问题、Python 问题和 B 的意见，不重复工作台的检查', () => {
  const failed = {...local, checks:[{...check, status:'fail' as const}]}
  const value = verdict({inventory:missing, applied:true, review:'changes', local:failed,
    python:{...python, report:{...pyReport, failed:2}, message:'private_name'},
    page:{...page, report:{...pageReport, progress:'fail', staleList:'fail'}}})
  assert.equal(value.tone, 'warn')
  assert.match(value.headline, /搜索任务/)
  assert.match(value.detail, /已经用到原项目/)
  assert.equal(value.repair.length, 4)
  assert.match(value.repair.join(''), /Python.*2 项.*任务进度.*旧列表.*B/)
  assert.doesNotMatch(value.repair.join(''), /搜索任务|private_name|index.html/)
  assert.deepEqual(verdict({local:failed}).repair, [])
  assert.equal(verdict({review:'changes'}).repair.length, 1)
  assert.equal(verdict({page:{...page, report:{...pageReport, staleList:'fail'}}}).repair.length, 1)
})

test('只读到部分结果、跳过、未覆盖、待核实或 B 有疑问时不推荐，不生成臆测的修复要求', () => {
  const inputs: Partial<VerdictInput>[] = [
    {review:'uncertain'}, {caution:true}, {inventory:undefined}, {inventory:missing},
    {inventory:{...inventory, status:'unknown'}}, {inventory:missing, python:{...python, extra:1}},
    {local:{...local, checks:[check, {...check, id:'file', status:'skip'}]}},
    {local:{...local, checks:[{...check, status:'skip', unverified:true}]}},
    {page:{...page, report:undefined}}, {page:{...page, report:{...pageReport, progress:'unknown'}}},
    {inventory:missing, python:{...python, report:undefined}},
    {inventory:missing, python:{...python, report:{...pyReport, skipped:1}}},
  ]
  for (const status of ['offline', 'checking', 'starting', 'running', 'ready', 'blocked', 'error'] as const) {
    inputs.push({inventory:missing, python, page:{...page, status}}, {inventory:missing, page, python:{...python, status}})
  }
  for (const input of inputs) {
    const result = verdict(input)
    assert.notEqual(result.tone, 'ok', JSON.stringify(input))
    assert.deepEqual(result.repair, [])
  }
})
