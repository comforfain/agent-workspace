import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { snapshotHash, type CandidateSnapshot } from '../server/competition-diff.ts'
import { inspectResult, localFindings, rechecked } from '../server/local-checks.ts'
import { checkVersion, notVerified, recommendChecks, type LocalCheck, type LocalReport } from '../shared/local-checks.ts'

function check(id: string, status: LocalCheck['status'] = 'pass', file = 'index.html') {
  return {id, status, file, label: '检查项', detail: '检查结果'}
}
function report(slot: string, ...checks: LocalReport['checks']): LocalReport {
  return {slot, checks, version: checkVersion, checkedAt: new Date().toISOString(), snapshotHash: 'a'.repeat(64)}
}
const filter = check('jobs-filter')
const search = check('jobs-search')
const good = report('A', filter, search)
const bad = report('B', filter, check(search.id, 'fail'))

test('副本缺少测试或没能核对时，不推荐直接选用，也不掩盖实际失败', () => {
  const complete = {status:'complete' as const, missingCount:0, samples:[]}
  assert.equal(recommendChecks([good, bad], 'pass', complete).choice, 'A')
  for (const inventory of [{...complete, status:'unknown' as const},
    {status:'missing' as const, missingCount:2, samples:['tests/test_example.py']}]) {
    for (const reports of [[good], [good, {...good, slot:'B'}], [good, bad]]) {
      const result = recommendChecks(reports, 'pass', inventory)
      assert.equal(result.choice, undefined)
      assert.equal(result.tone, 'warn')
    }
    assert.match(recommendChecks([good, bad], 'pass', inventory).headline, /方案 B 还有问题/)
    assert.match(recommendChecks([bad], 'pass', inventory).headline, /建议先修好/)
    assert.match(recommendChecks([good], 'changes', inventory).headline, /解决 B 找到的问题/)
  }
})

test('只看了文件、没跑完相同的操作或沿用旧版检查时，都不能推荐', () => {
  const skipped = check(search.id, 'skip')
  for (const reports of [
    [], [report('A', check('conflict'), check('syntax'))], [report('A', skipped)],
    [good, report('B', filter)], [good, report('B', filter, skipped)],
    [report('A', search, {...skipped, file:'other.html'})], [report('A', filter), bad],
    [{...good, version: checkVersion - 1}],
  ]) {
    const suggestion = recommendChecks(reports, 'pass')
    assert.equal(suggestion.choice, undefined)
    assert.notEqual(suggestion.tone, 'ok')
  }
})

test('双方都通过时不按文件数打破平局，两版都失败时不推荐', () => {
  const b = report('B', search, filter, check('syntax'), check('syntax', 'pass', 'extra.js'))
  const tied = recommendChecks([good, b])
  assert.equal(tied.tone, 'ok')
  assert.equal(tied.choice, undefined)
  const failed = recommendChecks([report('A', check(filter.id, 'fail')), bad])
  assert.equal(failed.tone, 'warn')
  assert.equal(failed.choice, undefined)
})

test('只有一版通过相同的功能检查才推荐，有复审疑问时保持谨慎', () => {
  for (const reports of [[good, bad], [bad, good], [good]]) {
    assert.equal(recommendChecks(reports, 'pass').choice, 'A')
    for (const review of ['changes', 'uncertain'] as const) {
      const suggestion = recommendChecks(reports, review)
      assert.equal(suggestion.tone, 'warn')
      assert.equal(suggestion.choice, undefined)
    }
  }
  const counted = recommendChecks([report('B', check('markdown-count', 'pass', 'task-count.mjs'))])
  assert.equal(counted.choice, 'B')
})

test('复测缺项、跳过、另一个文件通过，都不能证明上次的问题已修好', () => {
  const previous = report('A', check('syntax', 'fail', 'old.js'))
  for (const current of [
    good, report('A', filter, check('syntax', 'skip', 'old.js')),
    report('A', filter, check('syntax', 'pass', 'other.js')),
  ]) {
    const result = rechecked(current, previous)
    assert.equal(notVerified(result), true)
    assert.equal(result.checks.filter(c => c.file === 'old.js' && c.id === 'syntax' && c.status === 'skip').length, 1)
    const repeated = rechecked(current, result)
    assert.equal(notVerified(repeated), true, '连续复查也不能把未核实的问题当作已解决')
    assert.equal(repeated.checks.filter(c => c.unverified).length, 1)
    assert.equal(notVerified(rechecked(report('A', check('syntax', 'pass', 'old.js')), repeated)), false)
    assert.equal(recommendChecks([result], 'pass').choice, undefined)
    assert.equal(notVerified(current), false, '不能修改缓存中的原报告')
    assert.deepEqual(localFindings(result), [], '缺项不能作为可发给助手的修复建议')
  }
  const fixed = report('A', filter, check('syntax', 'pass', 'old.js'))
  assert.equal(notVerified(rechecked(fixed, previous)), false)
  assert.equal(notVerified(rechecked(previous, previous)), true)
  assert.equal(notVerified(rechecked(good, {...previous, slot:'B'})), false)
  assert.equal(notVerified(rechecked(good, {...previous, version: checkVersion - 1})), false)
})

function snapshot(source: string): CandidateSnapshot {
  const baseCommit = '1'.repeat(40)
  const content = Buffer.from(source)
  const hash = createHash('sha256').update(content).digest('hex')
  const files: CandidateSnapshot['files'] = [{path:'test.js', status:'added', mode:'100644', content, hash}]
  return {baseCommit, files, hash:snapshotHash(baseCommit, files)}
}

test('主动复查绕过同一快照的缓存，重新检查并替换报告，取消时不覆盖原结果', async () => {
  const source = snapshot('export const refresh = ;')
  const first = await inspectResult('no-repository', source, 'A')
  assert.equal(first.checks.find(c => c.id === 'syntax')?.status, 'fail')
  assert.strictEqual((await inspectResult('no-repository', source, 'B')).checks, first.checks)
  const renewed = await inspectResult('no-repository', source, 'B', undefined, {refresh:true})
  assert.notStrictEqual(renewed.checks, first.checks)
  assert.deepEqual(renewed.checks, first.checks)
  assert.equal(renewed.slot, 'B')
  await assert.rejects(inspectResult('no-repository', source, 'A', AbortSignal.abort(), {refresh:true}), {name:'AbortError'})
  assert.strictEqual((await inspectResult('no-repository', source, 'A')).checks, renewed.checks)
})

test('只用内存里的新增文件检查语法，跨方案复用不会串错版本', async () => {
  const original = snapshot('export const title = "fixture";')
  const a = await inspectResult('no-repository', original, 'A')
  const b = await inspectResult('no-repository', original, 'B')
  assert.equal(a.slot, 'A')
  assert.equal(b.slot, 'B')
  assert.equal(a.snapshotHash, original.hash)
  assert.deepEqual(a.checks, b.checks)
  assert.equal(a.checks.find(item => item.id === 'syntax')?.status, 'pass')
  assert.equal(recommendChecks([a]).choice, undefined)
  const failed = await inspectResult('no-repository', snapshot('const BROKEN_FIXTURE = ;'), 'B')
  assert.notEqual(failed.snapshotHash, b.snapshotHash)
  assert.equal(failed.checks.find(item => item.id === 'syntax')?.status, 'fail')
  assert.equal(localFindings(failed)[0]?.file, 'test.js')
  assert.doesNotMatch(JSON.stringify(failed), /BROKEN_FIXTURE/)
})

test('即使之前检查通过，摘要、清单或实际字节损坏都不能复用旧结果', async () => {
  const original = snapshot('const a = true;')
  const checked = await inspectResult('no-repository', original, 'A')
  assert.equal(checked.checks.find(c => c.id === 'syntax')?.status, 'pass')
  const [file] = original.files
  for (const corrupted of [
    {...original, hash:'0'.repeat(64)},
    {...original, files:[{...file, path:'other.js'}]},
    {...original, files:[{...file, content:Buffer.from('const a = ;')}]},
  ]) {
    const result = await inspectResult('no-repository', corrupted, 'B')
    assert.deepEqual(result.checks.map(c => c.status), ['skip'])
    assert.deepEqual(localFindings(result), [])
  }
  assert.deepEqual((await inspectResult('no-repository', original, 'A')).checks, checked.checks)
})
