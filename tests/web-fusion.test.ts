import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { Competition } from '../server/competition-store.ts'
import { Store } from '../server/store.ts'
import { previewVersion } from '../shared/preview.ts'
import type { RecommendationPreview } from '../shared/visual.ts'
import { code, combined, component, fixture, imageBytes, slots, style, visual } from './web-fusion-fixture.ts'

const prepareRecommendation = '/preview/recommendation/prepare'
const sendRecommendation = '/preview/recommendation/advice'

test('网页融合只写入一次独立 C，只带入已确认的两份点评，复验三版并保存结果', {timeout: 180_000}, async t => {
  const {post, preview, identity, input, original, plan, workspaces, writes, reads, completion, current,
    finish, git, head, dbPath, id, recommendations} = await fixture(t)
  assert.equal((await post({...identity, size: 'phone'}, prepareRecommendation)).statusCode, 409)
  const review = await post({...identity, confirm: true}, '/preview/advice')
  assert.equal(review.statusCode, 200, review.body)
  const prepared = await post({...identity, size: 'phone'}, '/preview/visual/prepare')
  assert.equal(prepared.statusCode, 200, prepared.body)
  const {token} = prepared.json()
  const image = await post({...identity, token, confirmImages: true}, '/preview/visual/advice')
  assert.equal(image.statusCode, 200, image.body)
  const {reviews} = await preview()
  assert.ok(reviews?.code && reviews.visual)
  assert.deepEqual(reviews.code, review.json().advice)
  assert.deepEqual(reviews.visual, {...image.json().advice, size: 'phone'})
  const assignment = {agentId: 'codex', model: 'fixture-c', reasoningEffort: 'medium'}
  const request = {...input, reviews, assignment, notes: '保留 A 的布局和 B 的计数器'}
  for (const altered of [{code: {...reviews.code, choice: 'A'}}, {visual: {...reviews.visual, size: 'desktop'}}]) {
    const rejected = await post({...request, reviews: altered})
    assert.equal(rejected.statusCode, 409, rejected.body)
  }
  assert.equal(writes.length, 0)
  await assert.rejects(realpath(plan.path), {code: 'ENOENT'})
  const results = await Promise.all([post(request), post(request)])
  assert.deepEqual(results.map(r => r.statusCode).sort(), [202, 409], results.map(r => r.body).join('\n'))
  const {fusion} = results.find(r => r.statusCode === 202)!.json<{competition: Competition}>().competition
  assert.ok(fusion)
  assert.equal(fusion.kind, 'web')
  assert.equal(fusion.path, plan.path)
  assert.equal(fusion.branch, plan.branch)
  assert.equal(fusion.baseRunId, null)
  assert.equal(fusion.suiteHash, null)
  assert.equal(writes.length, 1)
  const [{cwd, prompt, codexModel}] = writes
  assert.equal(cwd, plan.path)
  assert.deepEqual(codexModel, {model: assignment.model, reasoningEffort: assignment.reasoningEffort})
  assert.doesNotMatch(prompt, /private-|aw-webc-|secret-session|history-summary|old-patch|old-command|data:image|hidden-title/)
  assert.ok(!prompt.includes(token))
  const sent = JSON.parse(prompt.trim().split('\n').at(-1)!)
  assert.equal(sent.goal, '做一个阅读计划页面')
  assert.equal(sent.acceptance, '点击按钮计数')
  assert.equal(sent.notes, request.notes)
  assert.deepEqual(sent.reviews, {code, visual: {...visual, size: 'phone'}})
  assert.equal(sent.checks.length, 2)
  assert.equal(sent.candidates.length, 2)
  for (const [i, {slot}] of workspaces.entries()) {
    const candidate = sent.candidates[i]
    assert.equal(candidate.slot, slot)
    assert.equal(candidate.entry, 'Preview.tsx')
    assert.equal(candidate.files.length, 2)
    assert.deepEqual(new Set(candidate.files), new Set([
      {path: 'Preview.tsx', content: component(slot)}, {path: 'page.css', content: style(slot)},
    ]))
  }
  await writeFile(join(cwd, 'Preview.tsx'), component('C'))
  await writeFile(join(cwd, 'page.css'), style('C'))
  await writeFile(join(cwd, 'design.md'), 'private-unrelated-design')
  completion.resolve({ok: true, cancelled: false})
  const result = await finish()
  assert.equal(result.fusion?.status, 'succeeded', result.fusion?.error ?? '')
  assert.equal(result.fusion?.kind, 'web')
  assert.equal(result.fusion.notes, request.notes)
  assert.deepEqual(result.fusion?.checks?.map(c => [c.slot, c.ok, c.trials[0]?.outcome]),
    [['A', true, 'changed'], ['B', true, 'changed'], ['C', true, 'changed']])
  assert.equal(result.acceptance, undefined)
  assert.equal(result.review, undefined)
  assert.deepEqual(result.candidates.slice(0, 2), original.candidates)
  const updated = await preview()
  assert.deepEqual(updated.items.map(item => item.slot), ['A', 'B', 'C'])
  assert.ok(updated.items.every(item => 'componentId' in item && item.componentId))
  assert.equal(result.fusion?.version, previewVersion(updated.items))
  assert.equal(updated.reviews, undefined)
  assert.equal((await post(request)).statusCode, 409)
  assert.equal((await post({operation: 'merge', reviewId: fusion.id}, '/merge/preview')).statusCode, 409)
  assert.equal(writes.length, 1)
  assert.deepEqual(reads, ['code', 'visual'])
  await t.test('三版综合推荐只发送已核对的截图、变更源码和抽查摘要，确认不可重放，文件变化后失效', {timeout: 90_000}, async () => {
    const version = previewVersion(updated.items)!
    const target = {competitionId: result.id, expectedVersion: version}
    const prepare = {...target, size: 'phone'}
    assert.equal(updated.recommendation, undefined)
    assert.equal((await post({...prepare, images: ['fake']}, prepareRecommendation)).statusCode, 400)
    const response = await post(prepare, prepareRecommendation)
    assert.equal(response.statusCode, 200, response.body)
    const packet = response.json<RecommendationPreview>()
    assert.equal(packet.version, version)
    assert.equal(packet.model, 'fixture-model')
    assert.equal(packet.size, 'phone')
    assert.ok(typeof packet.token === 'string' && packet.token && packet.expiresAt > Date.now())
    assert.deepEqual(packet.images, slots.map(slot => ({slot, src: 'data:image/png;base64,' + imageBytes(slot).toString('base64')})))
    assert.equal(packet.goal, '做一个阅读计划页面')
    assert.equal(packet.acceptance, '点击按钮计数')
    const byPath = (a: {path: string}, b: {path: string}) => a.path.localeCompare(b.path)
    assert.deepEqual(packet.materials.map(item => ({...item, files: item.files.toSorted(byPath)})), slots.map(slot => ({
      slot, files: [{path: 'Preview.tsx', content: component(slot)}, {path: 'page.css', content: style(slot)}].sort(byPath),
      trials: [{kind: 'button', ordinal: 1, outcome: 'changed'}],
    })))
    const confirm = {...target, token: packet.token, confirmImages: true, confirmCode: true}
    for (const change of [{confirmImages: false}, {confirmCode: false}, {materials: []}, {images: ['fake']}]) {
      const refused = await post({...confirm, ...change}, sendRecommendation)
      assert.equal(refused.statusCode, 400, refused.body)
    }
    assert.deepEqual(reads, ['code', 'visual'])
    const answer = await post(confirm, sendRecommendation)
    assert.equal(answer.statusCode, 200, answer.body)
    const expected = {...combined, runId: version, model: packet.model, size: packet.size}
    assert.deepEqual(answer.json(), {recommendation: expected})
    assert.equal((await post(confirm, sendRecommendation)).statusCode, 409)
    const [call] = recommendations
    assert.equal(call.nativeSessionId, null)
    assert.equal(call.codexModel?.model, packet.model)
    assert.deepEqual(call.images, slots.map(imageBytes))
    assert.doesNotMatch(call.prompt, /private-|design\.md|aw-webc-|secret-session|history-summary|old-patch|old-command|data:image|hidden-title/)
    for (const hidden of [packet.token, token, request.notes, code.reason, visual.reason]) assert.ok(!call.prompt.includes(hidden))
    assert.deepEqual(JSON.parse(call.prompt.trim().split('\n').at(-1)!), {
      goal: packet.goal, acceptance: packet.acceptance, materials: packet.materials,
    })
    assert.deepEqual((await preview()).recommendation, expected)
    assert.deepEqual(current(), result)
    assert.equal((await post({operation: 'merge', reviewId: fusion.id}, '/merge/preview')).statusCode, 409)

    // 截图核对期间即使只改了样式，旧的确认凭证和旧版推荐也不能用于新文件。
    const desktop = await post({...target, size: 'desktop'}, prepareRecommendation)
    assert.equal(desktop.statusCode, 200, desktop.body)
    assert.equal(desktop.json().size, 'desktop')
    const css = join(cwd, 'page.css')
    await writeFile(css, style('A'))
    const oldConfirm = {...confirm, token: desktop.json().token}
    const stale = await post(oldConfirm, sendRecommendation)
    assert.equal(stale.statusCode, 409, stale.body)
    const changed = await preview()
    assert.equal(changed.recommendation, undefined)
    const changedVersion = previewVersion(changed.items)
    assert.ok(changedVersion && changedVersion !== version)
    assert.equal((await post({...prepare, expectedVersion: changedVersion}, prepareRecommendation)).statusCode, 409)
    await writeFile(css, style('C'))
    assert.equal((await post(oldConfirm, sendRecommendation)).statusCode, 409)
    assert.equal(writes.length, 1)
    assert.deepEqual(reads, ['code', 'visual', 'recommendation'])
    assert.deepEqual(current(), result)
  })
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
  for (const {path, slot} of workspaces) {
    assert.equal(await readFile(join(path, 'Preview.tsx'), 'utf8'), component(slot))
    assert.equal(await readFile(join(path, 'page.css'), 'utf8'), style(slot))
  }
  const reopened = new Store(dbPath)
  try { assert.deepEqual(reopened.competitions.get(id), result) } finally { reopened.close() }
})

test('未确认、请求夹带、敏感内容、快照或分支漂移均不创建网页 C，合法启动后可取消', {timeout: 90_000}, async t => {
  const {post, preview, input, original, current, workspaces, plan, writes, reads, git, finish} = await fixture(t)
  for (const change of [{confirmWrite: false}, {confirmCheck: false}, {images: ['image.png']},
    {assignment: {agentId: 'codex', model: 'unknown'}}]) {
    const response = await post({...input, ...change})
    assert.equal(response.statusCode, 400, response.body)
  }
  assert.equal((await post({...input, competitionId: randomUUID()})).statusCode, 409)
  assert.equal((await post({...input, notes: 'password=private-fixture-only'})).statusCode, 409)
  const css = join(workspaces[0].path, 'page.css')
  await writeFile(css, style('B'))
  assert.equal((await post(input)).statusCode, 409)
  // 即使用户确认的是新版本，也不能把源码里的凭证带进融合提示词。
  await writeFile(css, style('A') + ' /* token=private-fixture-only */')
  const expectedVersion = previewVersion((await preview()).items)
  assert.ok(expectedVersion && expectedVersion !== input.expectedVersion)
  const sensitive = await post({...input, expectedVersion})
  assert.equal(sensitive.statusCode, 409, sensitive.body)
  assert.doesNotMatch(sensitive.body, /private-fixture-only/)
  await writeFile(css, style('A'))
  await git('switch', '-c', 'other')
  assert.equal((await post(input)).statusCode, 409)
  await git('switch', 'main')
  assert.deepEqual(current(), original)
  assert.equal(writes.length, 0)
  await assert.rejects(realpath(plan.path), {code: 'ENOENT'})
  const started = await post(input)
  assert.equal(started.statusCode, 202, started.body)
  const fusionId = started.json().competition.fusion.id
  assert.equal((await post({fusionId: randomUUID()}, '/fusion/cancel')).statusCode, 409)
  assert.equal((await post({fusionId}, '/fusion/cancel')).statusCode, 200)
  const result = await finish()
  assert.equal(result.fusion?.status, 'cancelled')
  assert.deepEqual(result.candidates.slice(0, 2), original.candidates)
  assert.equal(result.acceptance, undefined)
  assert.equal(writes.length, 1)
  assert.deepEqual(reads, [])
})

test('无点评也可融合，首屏正常但点击报错的 C 复验失败，不自动重试或采用', {timeout: 60_000}, async t => {
  const {post, input, writes, reads, completion, finish} = await fixture(t)
  const started = await post(input)
  assert.equal(started.statusCode, 202, started.body)
  await writeFile(join(writes[0].cwd, 'Preview.tsx'),
    'export default function Preview(){return <button onClick={()=>{throw Error()}}>添加</button>}')
  completion.resolve({ok: true, cancelled: false})
  const result = await finish()
  assert.equal(result.fusion?.status, 'failed')
  assert.deepEqual(result.fusion?.checks?.map(c => [c.slot, c.trials[0]?.outcome]),
    [['A', 'changed'], ['B', 'changed'], ['C', 'error']])
  const prepare = {competitionId: result.id, expectedVersion: result.fusion?.version, size: 'phone'}
  assert.equal((await post(prepare, prepareRecommendation)).statusCode, 409)
  assert.equal(result.acceptance, undefined)
  assert.equal(result.review, undefined)
  assert.equal(writes.length, 1)
  assert.deepEqual(reads, [])
})
