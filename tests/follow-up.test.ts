import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkVersion, notVerified, type LocalReport} from '../shared/local-checks.ts'
import {previousIssues,type FollowUp} from '../shared/follow-up.ts'
import {checkRound,localFindings} from '../server/local-checks.ts'
import {followUpResult} from '../web/follow-up.ts'
import {resultVerdict} from '../web/result-verdict.ts'

const source = {choice:'B',snapshotHash:'b'.repeat(64)}
const hash = 'a'.repeat(64)
const checkedAt = '2026-12-15T07:00:00Z'
const check = {file:'task-count.mjs',id:'markdown-count',label:'统计任务',detail:'计数不对。',status:'fail' as const}
const old:LocalReport = {slot:'B',snapshotHash:source.snapshotHash,version:checkVersion,checkedAt,checks:[check]}
const local:LocalReport = {...old,slot:'A',snapshotHash:hash,checks:[{...check,status:'pass'}]}
const baseline:FollowUp = {...source,version:checkVersion,reviewCount:0,incomplete:false,issues:previousIssues(old)}
const current = {slot:'A',hash,source,baseline,local,inventory:{status:'complete' as const,missingCount:0,samples:[]}}
type Changes = Partial<Parameters<typeof followUpResult>[0]>
const progress = (updates:Changes = {}) => followUpResult({...current,...updates})!

test('从旧 B 接着改，新 A 的结果必须按旧版来源和本次版本分别核对', () => {
  assert.equal(progress().choice,'B')
  assert.equal(progress().rows[0].status,'pass')
  assert.equal(progress().pending,false)
  assert.equal(progress({source:undefined}),undefined)
  assert.equal(progress({slot:'B'}),undefined)
  for (const overrides of [{baseline:undefined},{baseline:{...baseline,version:0}},
    {baseline:{...baseline,choice:'A'}},{baseline:{...baseline,snapshotHash:hash}},
    {local:old},{local:{...local,checkedAt:'bad'}},{hash:'other'}]) {
    const result = progress(overrides)
    assert.equal(result.pending,true)
    assert.equal(result.incomplete,true)
    assert.deepEqual(result.rows,[])
  }
})

test('采用后修复可分别核对新 A、B，开始前的结果跟随旧问题，不跟随新检查的顺序', () => {
  const applied = {...source,applied:true}
  const checks = [check,{...check,file:'other.mjs'},{...check,id:'syntax'}]
  const base:FollowUp = {...baseline,issues:previousIssues({...old,checks}),before:['pass','fail','skip']}
  for (const slot of ['A','B']) {
    const current = {...local,slot,checks:checks.map(c => ({...c,status:'pass' as const})).reverse()}
    const result = progress({slot,source:applied,baseline:base,local:current})
    assert.equal(result.choice,'B')
    assert.equal(result.pending,false)
    assert.deepEqual(result.rows.map(row => [row.file,row.before,row.status]),[
      [check.file,'pass','pass'],['other.mjs','fail','pass'],[check.file,'skip','pass'],
    ])
  }
  assert.equal(progress({slot:'C',source:applied,baseline:base,local:{...local,slot:'C'}}),undefined)
  assert.equal(progress({slot:'B',source:{...source,applied:false},local:{...local,slot:'B'}}),undefined)
  assert.equal('before' in progress().rows[0],false)
})

test('不混用采用前后记录，起点记录残缺、来源或本轮检查对不上时不展示通过项', () => {
  const applied = {...source,applied:true}
  const base:FollowUp = {...baseline,before:['pass']}
  const request = {source:applied,baseline:base}
  const mismatches:Changes[] = [
    {source},{baseline},{baseline:{...base,before:[]}},{baseline:{...base,before:['pass','fail']}},
    {baseline:{...base,before:['invalid' as never]}},
    {baseline:{...base,issues:[...base.issues,...base.issues],before:['pass','fail']}},
    {source:{...applied,choice:'A'}},{source:{...applied,snapshotHash:hash}},
    {slot:'B'},{local:{...local,version:0}},{local:{...local,checkedAt:'bad'}},
    {hash:'bad',local:{...local,snapshotHash:'bad'}},{local:{...local,snapshotHash:source.snapshotHash}},
  ]
  for (const overrides of mismatches) {
    const result = progress({...request,...overrides})
    assert.equal(result.pending,true)
    assert.equal(result.incomplete,true)
    assert.deepEqual(result.rows,[])
  }
})

test('开始前正常的检查若复发、漏测或无法核实，本轮仍需处理', () => {
  const request:Changes = {source:{...source,applied:true},baseline:{...baseline,before:['pass']}}
  const ok = local.checks[0]
  for (const checks of [[check],[{...ok,unverified:true}],[ok,ok],[{...ok,file:'renamed.mjs'}]]) {
    const result = progress({...request,local:{...local,checks}})
    assert.equal(result.pending,true)
    assert.equal(result.rows[0].before,'pass')
    assert.equal(result.rows[0].status,checks[0] === check ? 'fail' : 'skip')
  }
})

test('新 B 只有补测和审查意见，也要保留待核实的项目', () => {
  const result = progress({
    slot:'B',local:{...local,slot:'B'},source:{...source,choice:'A',applied:true},
    baseline:{...baseline,choice:'A',issues:[],before:[],progress:true,python:3,reviewCount:2},
    page:{status:'done',snapshotHash:hash,report:{checkedAt,progress:'pass',staleList:'pass'}},
  })
  assert.deepEqual(result.rows,[])
  assert.equal(result.pending,true)
  assert.equal(result.reviewCount,2)
  assert.match(result.supplement!.join(''),/这次通过了。.*上次 Python 补测有 3 项没通过。.*还没有这版/)
})

test('首轮通过后再次检查，漏测、检查改名、文件改名和歧义都不能让旧失败消失', () => {
  const first = checkRound(local,undefined,baseline)
  assert.equal(notVerified(first),false)
  const ok = local.checks[0]
  for (const checks of [[],[ok,ok],[{...ok,file:'other.mjs'}],[{...ok,id:'syntax'}],[{...ok,status:'skip' as const}]]) {
    const last = checkRound({...local,checks},first,baseline)
    assert.equal(notVerified(last),true)
    assert.equal(progress({local:last}).rows[0].status,'skip')
    assert.equal(localFindings(last).length,0)
    assert.equal(notVerified(checkRound({...local,checks},last,baseline)),true)
  }
  assert.deepEqual(local.checks,[{...check,status:'pass'}])
  const duplicate = previousIssues({...old,checks:[check,check]})
  assert.equal(notVerified(checkRound(local,undefined,{...baseline,issues:duplicate})),true)
  const another = {...check,file:'also.mjs'}
  const failed = checkRound({...local,checks:[check]}, {...local,checks:[another]},baseline)
  assert.equal(failed.checks.find(c=>c.file===check.file)?.status,'fail')
  assert.equal(failed.checks.find(c=>c.file===another.file)?.unverified,true)
})

test('旧网页脚本按两种操作分别核对，没有同版结果时不能引用上次通过', () => {
  const base = {...baseline,progress:true as const,staleList:true as const}
  const page = {status:'done' as const,snapshotHash:hash,report:{checkedAt,progress:'pass' as const,staleList:'pass' as const}}
  const done = progress({baseline:base,page})
  assert.equal(done.pending,false)
  assert.equal(done.supplement?.length,2)
  const partial = progress({baseline:base,page:{...page,report:{...page.report,staleList:'fail'}}})
  assert.equal(partial.pending,true)
  assert.match(partial.supplement!.join(''),/这次通过了.*这次仍有问题/)
  for (const value of [undefined,{...page,snapshotHash:'old'},{...page,status:'none' as const}]) {
    const result = progress({baseline:base,page:value})
    assert.equal(result.pending,true)
    assert.ok(result.supplement?.every(line=>line.includes('还没核实')))
  }
})

test('Python 汇总数字和 B 的审查不能算作逐条通过，已有明确失败仍优先提示修复', () => {
  const inventory = {status:'missing' as const,missingCount:2,samples:[]}
  const py = {...baseline,python:2}
  const python = {status:'done' as const,snapshotHash:hash,extra:2,report:{total:127,failed:0,skipped:0,files:4,checkedAt}}
  const matched = progress({baseline:py,python,inventory})
  assert.match(matched.supplement![0],/2 项没通过.*127 项.*无法逐项核对/)
  assert.doesNotMatch(progress({baseline:py,python:{...python,extra:1},inventory}).supplement![0],/127/)
  for (const result of [matched,progress({baseline:{...baseline,reviewCount:2}}),progress({baseline:{...baseline,incomplete:true}})]) {
    assert.equal(result.pending,true)
    const verdict = resultVerdict({...current,pendingFollowUp:result.pending,review:'pass'})
    assert.equal(verdict.tone,'warn')
    assert.equal(verdict.repair.length,0)
  }
  assert.match(resultVerdict({...current,pendingFollowUp:true,local:{...local,checks:[check]}}).headline,/统计任务.*没通过/)
})
