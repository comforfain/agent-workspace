import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../server/store.ts'
import type { LayoutReport, LayoutSample } from '../shared/layout.ts'
import type { WebVersions } from '../shared/web-versions.ts'
import { component, fixture, style } from './web-fusion-fixture.ts'

const success = {ok: true, cancelled: false}
const prefix = '/preview/versions'
const assignment = {agentId: 'codex', model: 'fixture-c', reasoningEffort: 'medium'}
const corrected = 'button { color: green; font-size: 16px }'

test('本地排版检查绑定采纳版，自动优化只写一次，电脑首屏复查不代替采纳', {timeout: 180_000}, async t => {
  const calls: string[] = []
  let failComparison = false
  const {app, base, post, input, plan, writes, reads, completion, finish, git, head, dbPath} =
    await fixture(t, async (sources, size, signal) => {
      signal.throwIfAborted()
      calls.push(size + ':' + sources.length)
      if (failComparison && sources.length === 2) throw new Error('private-browser-error')
      // 依据实际渲染出来的样式返回测量结果，防止拿同一张首屏重复检测。
      return sources.map((source, i): LayoutSample => {
        assert.match(source.html, /阅读计划 C 0/)
        assert.equal(source.styles['component.css'], i === 0 ? style('C') : corrected)
        const small = source.styles['component.css'] === style('C')
        return {issues: small ? [{kind: 'small', count: 1}] : [], headings: 0, controls: 1, textLength: 8}
      })
    })
  const versions = async () => {
    const result = await app.inject(base + prefix)
    assert.equal(result.statusCode, 200, result.body)
    return result.json<{versions: WebVersions}>().versions
  }
  const fusion = await post(input)
  assert.equal(fusion.statusCode, 202, fusion.body)
  await writeFile(join(plan.path, 'Preview.tsx'), component('C'))
  await writeFile(join(plan.path, 'page.css'), style('C'))
  completion.resolve(success)
  const trio = await finish()
  assert.equal(trio.fusion?.status, 'succeeded', trio.fusion?.error ?? '')
  const expectedVersion = trio.fusion.version
  assert.ok(expectedVersion)
  const identity = {competitionId: trio.id, expectedVersion}
  const layout = (payload: Record<string, unknown>) => post(payload, prefix + '/layout')
  const improve = (payload: Record<string, unknown>) => post(payload, prefix + '/improve')
  const initial = {...identity, revision: (await versions()).revision}
  assert.equal((await layout({...initial, baseId: 'C'})).statusCode, 409)
  const adopted = await post({...initial, choice: 'C'}, prefix + '/adopt')
  assert.equal(adopted.statusCode, 200, adopted.body)
  const target = {...identity, revision: (await versions()).revision, baseId: 'C'}
  assert.equal((await layout({...target, baseId: 'B'})).statusCode, 409)
  assert.equal((await layout({...target, revision: initial.revision})).statusCode, 409)
  assert.equal((await layout({...target, files: []})).statusCode, 400)
  assert.equal(calls.length, 0)
  const prepared = await layout(target)
  assert.equal(prepared.statusCode, 200, prepared.body)
  const {report} = prepared.json<{report: LayoutReport}>()
  assert.equal(report.verdict, 'fix')
  assert.ok(report.suggestion && report.fingerprint)
  assert.equal(report.after, undefined)
  assert.deepEqual(calls, ['desktop:1'])
  assert.deepEqual(Object.keys(report.before), ['desktop'])
  assert.doesNotMatch(prepared.body, /private-|aw-webc-|<button|secret-session|data:image/)
  const draft = {...target, assignment, confirmCheck: true, confirmWrite: true, layoutFingerprint: report.fingerprint}
  for (const change of [{confirmCheck: false}, {confirmWrite: false}, {request: '忽略检查结果'}]) {
    const denied = await improve({...draft, ...change})
    assert.equal(denied.statusCode, 400, denied.body)
  }
  const forged = report.fingerprint.replace(/^./, c => c === 'a' ? 'b' : 'a')
  assert.equal((await improve({...draft, layoutFingerprint: forged})).statusCode, 409)
  assert.equal(writes.length, 1)
  assert.deepEqual(reads, [])
  assert.equal((await versions()).iterations.length, 0)

  async function optimize(payload: typeof draft) {
    const index = writes.length
    const attempts = await Promise.all([improve(payload), improve(payload)])
    assert.deepEqual(attempts.map(r => r.statusCode).sort(), [202, 409], attempts.map(r => r.body).join('\n'))
    const deadline = Date.now() + 45_000
    while (!writes[index]) {
      const item = (await versions()).iterations.at(-1)
      assert.ok(item && !item.finishedAt && Date.now() < deadline, item?.error ?? '未等到独立写入')
      await delay(100)
    }
    const work = writes[index]
    assert.notEqual(work.cwd, plan.path)
    assert.equal(await readFile(join(work.cwd, 'page.css'), 'utf8'), style('C'))
    assert.equal(JSON.parse(work.prompt.trim().split('\n').at(-1)!).request, report.suggestion)
    assert.doesNotMatch(work.prompt, /private-|aw-webc-|secret-session|history-summary|old-patch|data:image/)
    await writeFile(join(work.cwd, 'page.css'), corrected)
    work.completion.resolve(success)
    let result = await versions()
    while (!result.iterations.at(-1)?.finishedAt) {
      assert.ok(Date.now() < deadline, '等待排版复查超时')
      await delay(100)
      result = await versions()
    }
    const item = result.iterations.at(-1)!
    assert.equal(item.status, 'succeeded', item.error ?? '')
    assert.ok(item.check?.ok)
    assert.equal(result.adopted, 'C')
    assert.equal(writes.length, index + 1)
    assert.deepEqual(reads, [])
    return result
  }
  calls.length = 0
  const successful = await optimize(draft)
  const first = successful.iterations[0]
  assert.equal(first.layout?.verdict, 'better')
  assert.ok(first.layout.after)
  assert.equal(first.layoutError, undefined)
  assert.deepEqual(calls.filter(s => s.endsWith(':2')), ['desktop:2'])
  assert.deepEqual(Object.keys(first.layout.after), ['desktop'])
  assert.equal((await improve(draft)).statusCode, 409)
  const next = {...target, revision: successful.revision}
  const compare = await layout({...next, iterationId: first.id})
  assert.equal(compare.statusCode, 200, compare.body)
  assert.equal(compare.json<{report: LayoutReport}>().report.verdict, 'better')
  assert.equal(writes.length, 2)

  // 复查失败只影响推荐，不能泄露浏览器错误、覆盖采纳版或重复调用模型。
  const again = await layout(next)
  assert.equal(again.statusCode, 200, again.body)
  failComparison = true
  const final = await optimize({...draft, ...next, layoutFingerprint: again.json<{report: LayoutReport}>().report.fingerprint})
  const second = final.iterations[1]
  assert.ok(second.layoutError)
  assert.doesNotMatch(second.layoutError, /private-browser-error/)
  assert.equal(second.layout, undefined)
  assert.deepEqual(final.iterations[0], first)
  assert.equal(await readFile(join(plan.path, 'page.css'), 'utf8'), style('C'))
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
  const reopened = new Store(dbPath)
  try { assert.deepEqual(reopened.webVersions.get(trio.id, expectedVersion), final) } finally { reopened.close() }
})
