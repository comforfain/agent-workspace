import assert from 'node:assert/strict'
import test from 'node:test'
import {checkVersion, type LocalReport} from '../shared/local-checks.ts'
import {compareResults,previewCautions, type CompareInput} from '../web/result-comparison.ts'

const complete = {status:'complete' as const, missingCount:0, samples:[]}
const count = {id:'markdown-count', label:'统计任务', status:'pass' as const, file:'task-count.mjs', detail:'通过'}
const syntax = {...count, id:'syntax', label:'文件格式'}
const search = {...count, id:'jobs-search', label:'搜索'}
test('网页问题只标记对应方案，无法核对版本时不推荐任何一版', () => {
  const a = lane('A')
  const b = lane('B')
  const result = compareResults([a,{...b,preview:'issue'}])
  assert.equal(result.suggested,undefined)
  assert.match(result.headline,/方案 B 的网页操作/)
  assert.deepEqual(result.rows.map(row => row.tone),['ok','warn'])
  const mismatch = compareResults([{...a,preview:'mismatch'},lane('B',[{...count,status:'fail'}])])
  assert.match(mismatch.headline,/对不上/)
  assert.equal(mismatch.suggested,undefined)
})
function lane(slot:string, checks:LocalReport['checks'] = [count]):CompareInput {
  const hash = slot.toLowerCase().repeat(64)
  return {slot, hash, inventory:complete, fresh:{slot, checks, snapshotHash:hash,
    version:checkVersion, checkedAt:'2026-12-15T07:00:00Z'}}
}
const a = lane('A')
const b = lane('B')
const bad = lane('B', [{...count, status:'fail'}])
const old = (input:CompareInput):CompareInput => ({...input, previous:input.fresh, fresh:undefined})

test('旧问题没有复测时不推荐该版，也不把缺项算成失败', () => {
  const pending = {...a,historyGap:true}
  const comparison = compareResults([pending,bad])
  assert.equal(comparison.suggested,undefined)
  assert.match(comparison.rows[0].summary,/上次.*没测到/)
  assert.match(comparison.detail,/上次/)
  assert.deepEqual(previewCautions([pending,b]),['A'])
  const partial = compareResults([pending,old(b)])
  assert.equal(partial.purpose,'check')
  assert.equal(partial.suggested,'B')
  assert.doesNotMatch(compareResults([{...pending,checking:true},b]).headline,/上次/)
  assert.match(compareResults([{...pending,error:'失败'},b]).headline,/重新验收/)
})

test('预览的检查提醒只来自可核对的自动记录，不能把用户反馈算成验收失败', () => {
  assert.deepEqual(previewCautions([{...a,trial:'issue'},bad]),['B'])
  assert.deepEqual(previewCautions([a,old(bad)]),['B'])
  assert.deepEqual(previewCautions([a,{...old(bad),hash:'other'}]),[])
  assert.deepEqual(previewCautions([{...a,checking:true},{...b,error:'private'}]),['A','B'])
  assert.deepEqual(previewCautions([{...a,preview:'mismatch'},{...b,preview:'issue'}]),['A','B'])
  assert.deepEqual(previewCautions([a,b]),[])
})

test('旧记录保留单独标识，只建议验收还没验的那版，不按历史指派赢家', () => {
  const both = compareResults([old(a),old(bad)])
  assert.equal(both.suggested,undefined)
  assert.ok(both.rows.every(row => row.source === '上次检查' && row.tone !== 'ok'))
  assert.match(both.rows[1].summary,/统计任务.*没通过/)
  assert.doesNotMatch(both.headline,/先试|更好/)
  const next = compareResults([a,old(bad)])
  assert.equal(next.suggested,'B')
  assert.match(next.headline,/验收方案 B/)
  const none = compareResults([old(a),{slot:'B',hash:b.hash}])
  assert.equal(none.rows[1].source,'还没验收')
  assert.equal(none.suggested,undefined)
})

test('运行中、出错、版本不符时不用上次的通过数据，也不展示原始错误', () => {
  for (const input of [{...b,checking:true},{...b,error:'D:/secret/private'}, {...b,hash:'new'},
    {...b,fresh:a.fresh}, {...b,fresh:{...b.fresh!,version:checkVersion-1}},lane('B',[])]) {
    const value = compareResults([a,{...input,previous:b.fresh}])
    assert.notEqual(value.rows[1].tone,'ok')
    assert.doesNotMatch(JSON.stringify(value),/secret|先试方案|按使用感受/)
    assert.notEqual(value.suggested,'A')
  }
  const stale = compareResults([a,{...old(b),hash:'changed'}])
  assert.equal(stale.rows[1].source,'还没验收')
  assert.equal(compareResults([a,{...b,checking:true}]).suggested,undefined)
})

test('只有两版当前功能、清单都可比才建议先试一版，不按文件数量打破平局', () => {
  for (const inputs of [[a,bad],[bad,a]]) {
    const result = compareResults(inputs)
    assert.equal(result.suggested,'A')
    assert.match(result.headline,/先试方案 A/)
    assert.match(result.detail,/B.*统计任务/)
    assert.deepEqual(result.rows.map(r => r.slot),inputs.map(i => i.slot))
  }
  const tie = compareResults([lane('A',[count,syntax,syntax]),b])
  assert.equal(tie.suggested,undefined)
  assert.match(tie.detail,/顺手/)
  const failed = compareResults([lane('A',[{...count,status:'fail'}]),bad])
  assert.equal(failed.suggested,undefined)
  assert.match(failed.headline,/两版.*问题/)
})

test('手动试出了问题时保留自动检查内容，哪版都不推荐，也不把另一版当赢家', () => {
  const issue = {...a, trial:'issue' as const}
  for (const inputs of [[issue,b], [bad,issue], [old(issue),old(b)], [issue,{...bad,trial:'issue' as const}]]) {
    const result = compareResults(inputs)
    const tried = result.rows.find(row => row.slot === 'A')!
    assert.equal(tried.tone,'warn')
    assert.match(tried.summary,/正常/)
    assert.match(result.headline,/试用.*问题/)
    assert.doesNotMatch(result.headline + result.detail,/建议先试|两版试过的功能都正常/)
    assert.equal(result.suggested,undefined)
  }
  const both = compareResults([issue,{...bad,trial:'issue'}])
  assert.match(both.headline,/两版/)
  assert.match(both.rows[1].summary,/统计任务.*没通过/)
})

test('手动试用正常不能盖过未验收或检查失败，手动问题也不影响检查进度和重验', () => {
  for (const other of [bad, old(b), {slot:'B',hash:b.hash}, {...b,error:'异常'}]) {
    assert.deepEqual(compareResults([a,{...other,trial:'ok'}]),compareResults([a,other]))
  }
  const issue = {...a,trial:'issue' as const}
  const busy = compareResults([{...issue,checking:true},b])
  assert.match(busy.headline,/正在验收方案 A/)
  assert.equal(busy.rows[0].tone,'warn')
  assert.equal(busy.suggested,undefined)
  const retry = compareResults([{...issue,error:'版本已变'},b])
  assert.equal(retry.purpose,'retry')
  assert.equal(retry.suggested,'A')
  assert.match(retry.rows[0].summary,/重新验收/)
})

test('不在清单缺失、只验文件、跳过、操作范围不同或补测未核实时建议赢家', () => {
  for (const other of [lane('A',[syntax]),lane('A',[count,{...syntax,status:'skip'}]),
    lane('A',[count,{...count,status:'skip',unverified:true}]),lane('A',[count,count]),
    {...a,inventory:undefined},{...a,inventory:{...complete,status:'unknown' as const}},
    {...a,inventory:{...complete,status:'missing' as const,missingCount:1}},{...a,hasSupplement:true}]) {
    for (const right of [b,bad]) {
      const result = compareResults([other,right])
      assert.equal(result.suggested,undefined)
      assert.doesNotMatch(result.headline + result.detail,/先试方案|顺手/)
    }
  }
  for (const status of ['pass','fail'] as const) {
    const jobs = compareResults([lane('A',[search]),lane('B',[{...search,status}])])
    assert.equal(jobs.suggested,undefined)
    assert.match(jobs.detail,/补测|网页脚本/)
    assert.ok(jobs.rows.every(row => row.tone !== 'ok'))
    if (status === 'fail') assert.match(jobs.rows[1].summary,/搜索.*没通过/)
  }
})
