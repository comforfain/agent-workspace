import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexRun, startCodexWriteRun } from '../server/native.ts'
import { Store } from '../server/store.ts'
import { inProgress, type AutomaticStatus } from '../shared/automatic.ts'
import { previewVersion, type PreviewResponse } from '../shared/preview.ts'
import type { WebVersions } from '../shared/web-versions.ts'
import { code, combined, component, slots, style } from './web-fusion-fixture.ts'

const primary = {model: 'fixture-a', reasoningEffort: 'low'}
const secondary = {model: 'fixture-b', reasoningEffort: 'medium'}
const success = {ok: true, cancelled: false}
const improved = 'button { color: red; font-size: 16px }'
const data = (prompt: string) => JSON.parse(prompt.trim().split('\n').at(-1)!)

async function fixture(t: TestContext, pauseFusion = false, timeoutSlot?: 'A' | 'C') {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-pipeline-'))
  const project = join(temp.path, 'repo')
  const dataDir = join(temp.path, 'data')
  const desktopRoot = join(temp.path, 'desktop')
  const store = new Store(':memory:')
  let app: Awaited<ReturnType<typeof createApp>>
  t.after(async () => {
    await app?.close()
    store.close()
    await temp.remove()
  })
  await mkdir(project)
  await mkdir(dataDir)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], {cwd: project, windowsHide: true, env: {...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0'}})).stdout.trim()
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(join(project, 'base.md'), 'private-base-document')
  await git('add', '--', 'base.md')
  await git('commit', '-m', 'base')
  const head = await git('rev-parse', 'HEAD')
  const projectId = store.addProject(project).id
  const runtime = {name: 'fixture', installed: true, version: 'test'}
  const writes: Parameters<typeof startCodexWriteRun>[0][] = []
  const reads: Parameters<typeof startCodexRun>[0][] = []
  const order: string[] = []
  const cancelled: string[] = []
  let captures = 0
  const agents = nativeAgents({
    runtimes: {codex: runtime, antigravity: runtime}, codexModel: primary,
    models: [{model: secondary.model, efforts: [secondary.reasoningEffort]}],
    startWrite(input) {
      const task = store.tasks.list(projectId)[0]
      const slot = task.workspaces.find(w => w.path === input.cwd)?.slot ??
        (store.competitions.get(task.id)?.fusion?.path === input.cwd ? 'C' : 'improve')
      writes.push(input)
      order.push(slot)
      if (slot === 'C' && pauseFusion) {
        const {promise, resolve} = Promise.withResolvers<typeof success>()
        return {done: promise, cancel() { cancelled.push(slot); resolve({ok: false, cancelled: true}) }}
      }
      const done = (async () => {
        assert.ok((await realpath(input.cwd)).startsWith(desktopRoot + sep))
        if (slot === 'improve') {
          // 三版推荐故意选择 A，验证优化跟随推荐，不会固定使用融合版或初次点评选中的 B。
          assert.equal(await readFile(join(input.cwd, 'Preview.tsx'), 'utf8'), component('A'))
          assert.equal(await readFile(join(input.cwd, 'page.css'), 'utf8'), style('A'))
          await writeFile(join(input.cwd, 'page.css'), improved)
        } else {
          await writeFile(join(input.cwd, 'Preview.tsx'), component(slot))
          await writeFile(join(input.cwd, 'page.css'), style(slot))
          if (timeoutSlot && slot === timeoutSlot) {
            input.onSessionId(randomUUID())
            input.onEvent({kind: 'assistant', text: slot + ' 已生成网页，等待退出。'})
            input.onUsage?.({inputTokens: 320, outputTokens: 128})
            return {ok: false, cancelled: false, error: slot === 'C'
              ? 'Codex 已返回结果，但进程在 30 秒内未正常退出。' : 'Codex 运行超过 15 分钟'}
          }
        }
        return success
      })()
      return {done, cancel() { cancelled.push(slot) }}
    },
    startRun(input) {
      const trio = reads.length === 1
      reads.push(input)
      order.push(trio ? 'recommend' : 'compare')
      input.onEvent({kind: 'assistant', text: JSON.stringify(trio ? {...combined, choice: 'A'} : code)})
      return {done: Promise.resolve(success), cancel() { cancelled.push('read') }}
    },
  })
  app = await createApp({store, defaultProjectPath: project, agents, dataDir, desktopRoot,
    async visualCapture() { captures++; throw new Error('本流程不使用截图') },
    async measureLayout(sources, size, signal) {
      signal.throwIfAborted()
      assert.equal(size, 'desktop')
      return sources.map(source => {
        assert.match(source.html, /阅读计划 [ABC] 0/)
        const small = source.styles['component.css'] === style('A')
        return {headings: 0, controls: 1, textLength: 8, issues: small ? [{kind: 'small', count: 1}] : []}
      })
    },
  })
  const body = {requestId: randomUUID(), goal: '做一个可点击计数的阅读计划页',
    assignments: {A: {agentId: 'codex'}, B: {agentId: 'codex', ...secondary}},
    confirmWorkspaces: true, confirmWrite: true, confirmCheck: true, confirmAdvice: true, confirmPipeline: true}
  const post = (patch: Record<string, unknown> = {}) => app.inject({
    method: 'POST', url: '/api/projects/' + projectId + '/automatic', payload: {...body, ...patch},
  })
  async function start() {
    const response = await post()
    assert.equal(response.statusCode, 202, response.body)
    const {taskId} = response.json<{taskId: string}>()
    const base = '/api/tasks/' + taskId
    async function waitFor(ready = () => false) {
      const deadline = Date.now() + 210_000
      for (;;) {
        const state = await app.inject(base)
        assert.equal(state.statusCode, 200, state.body)
        const {automatic} = state.json<{automatic: AutomaticStatus}>()
        assert.ok(automatic, state.body)
        if (!inProgress(automatic) || ready()) return automatic
        assert.ok(Date.now() < deadline, '完整协作超时，最后阶段为 ' + automatic.stage)
        await delay(150)
      }
    }
    return {taskId, base, waitFor}
  }
  return {app, store, head, git, projectId, body, post, start, writes, reads, order, cancelled, captures: () => captures}
}

test('仅复核超时的 A 并续跑，防止旧页面、重复提交和隐式付费，不改写原始执行', {timeout: 260_000}, async t => {
  const {app, start, order, store, captures, git, head} = await fixture(t, false, 'A')
  const {taskId, base, waitFor} = await start()
  assert.equal((await waitFor()).stage, 'attention')
  const before = store.competitions.get(taskId)!
  assert.equal(before.status, 'partial')
  const preview = (await app.inject(base + '/preview')).json<PreviewResponse>()
  const payload = {competitionId: before.id, version: previewVersion(preview.items), confirmPipeline: true,
    confirmWorkspaces: true, confirmCheck: true, confirmWrite: true, confirmAdvice: true}
  const resume = (patch = {}) => app.inject({method: 'POST', url: base + '/automatic/resume', payload: {...payload, ...patch}})
  for (const patch of [{confirmCheck: false}, {confirmWrite: false}, {confirmPipeline: false}, {confirmRepair: true},
    {confirmAdvice: false}, {confirmWorkspaces: false}, {confirmPipeline: 'true'}]) assert.equal((await resume(patch)).statusCode, 400)
  assert.equal((await resume({competitionId: randomUUID()})).statusCode, 409)
  assert.equal((await resume({version: 'old'})).statusCode, 202)
  assert.equal((await waitFor()).stage, 'attention')
  assert.equal(store.competitions.get(taskId)?.status, 'partial')
  assert.deepEqual(order.slice().sort(), ['A', 'B'])
  const accepted = await resume()
  assert.equal(accepted.statusCode, 202, accepted.body)
  assert.equal((await resume()).statusCode, 409)
  const finished = await waitFor()
  assert.equal(finished.stage, 'complete', JSON.stringify({finished, order}))
  assert.equal(finished.resuming, 'pair')
  const after = store.competitions.get(taskId)!
  assert.deepEqual(after.candidates[0].executions[0], before.candidates[0].executions[0])
  assert.equal(after.candidates[0].executions[1].recoveredFrom, before.candidates[0].executions[0].id)
  assert.equal(after.candidates[0].executions[1].usage, null)
  assert.deepEqual(after.candidates[1], before.candidates[1])
  assert.equal((await app.inject(base + '/preview/original/' + before.candidates[0].id)).statusCode, 404)
  assert.equal((await resume()).statusCode, 409)
  assert.deepEqual(order.slice(2), ['compare', 'C', 'recommend', 'improve'])
  assert.equal(captures(), 0)
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
})

test('从超时的 C 只接着比较三版并按需优化，拒绝旧的两版授权和重复请求', {timeout: 260_000}, async t => {
  const {app, start, order, store, captures, git, head} = await fixture(t, false, 'C')
  const {taskId, base, waitFor} = await start()
  assert.equal((await waitFor()).stage, 'attention')
  const before = store.competitions.get(taskId)!
  assert.equal(before.fusion?.status, 'failed')
  assert.deepEqual(order.slice(2), ['compare', 'C'])
  const preview = (await app.inject(base + '/preview')).json<PreviewResponse>()
  assert.equal(preview.items.length, 3)
  const payload = {competitionId: before.id, version: previewVersion(preview.items), confirmPipeline: true,
    confirmWorkspaces: true, confirmCheck: true, confirmWrite: true, confirmAdvice: true}
  const resume = (patch = {}) => app.inject({method: 'POST', url: base + '/automatic/resume', payload: {...payload, ...patch}})
  assert.equal((await resume({confirmAdvice: false})).statusCode, 400)
  assert.equal((await resume({version: previewVersion(preview.items.slice(0, 2))})).statusCode, 202)
  assert.equal((await waitFor()).stage, 'attention')
  assert.deepEqual(store.competitions.get(taskId), before)
  assert.deepEqual(order.slice(2), ['compare', 'C'])
  const result = await resume()
  assert.equal(result.statusCode, 202, result.body)
  assert.equal((await resume()).statusCode, 409)
  const finished = await waitFor()
  assert.equal(finished.stage, 'complete', JSON.stringify({finished, order}))
  assert.equal(finished.resuming, 'fusion')
  const after = store.competitions.get(taskId)!
  assert.deepEqual(after.candidates.slice(0, 2), before.candidates.slice(0, 2))
  assert.deepEqual(after.candidates[2].executions[0], before.candidates[2].executions[0])
  assert.equal(after.fusion?.status, 'succeeded')
  assert.equal(after.fusion?.recoveredFrom, before.fusion!.id)
  assert.equal(after.fusion?.usage, null)
  assert.equal((await resume()).statusCode, 409)
  assert.deepEqual(order.slice(2), ['compare', 'C', 'recommend', 'improve'])
  const latest = (await app.inject(base + '/preview')).json<PreviewResponse>()
  assert.equal(latest.recommendation?.runId, previewVersion(latest.items))
  assert.equal(latest.versions?.iterations.length, 1)
  assert.equal(latest.versions?.adopted, undefined)
  assert.equal(captures(), 0)
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
})

test('完整协作在启动前核对授权，只对推荐版优化一次，重放请求不追加调用，采纳仍需单独操作',
  {timeout: 260_000}, async t => {
    const {app, store, head, git, projectId, body, post, start, writes, reads, order, cancelled, captures} = await fixture(t)
    for (const patch of [{confirmPipeline: 1}, {confirmPipeline: 'true'}, {confirmPipeline: null}, {confirmAdvice: false},
      {confirmWrite: false}, {confirmCheck: false}, {confirmWorkspaces: false}, {confirmImages: true}, {choice: 'A'}]) {
      const invalid = await post(patch)
      assert.equal(invalid.statusCode, 400, invalid.body)
    }
    assert.deepEqual(store.tasks.list(projectId), [])
    assert.deepEqual(order, [])
    const {taskId, base, waitFor} = await start()
    const replay = async () => {
      const response = await post()
      assert.equal(response.statusCode, 200, response.body)
      assert.equal(response.json().taskId, taskId)
    }
    await replay()
    const status = await waitFor()
    assert.equal(status.stage, 'complete', JSON.stringify({status, order}))
    await replay()
    assert.deepEqual(store.tasks.list(projectId).map(task => task.id), [taskId])
    assert.deepEqual(order.slice(0, 2).sort(), ['A', 'B'])
    assert.deepEqual(order.slice(2), ['compare', 'C', 'recommend', 'improve'])
    assert.equal(captures(), 0)
    assert.deepEqual(cancelled, [])
    assert.equal(new Set(writes.map(input => input.cwd)).size, 4)
    assert.deepEqual(writes.map(w => w.codexModel), order.filter(k => !['compare', 'recommend'].includes(k))
      .map(slot => slot === 'A' ? primary : secondary))
    for (const read of reads) {
      assert.equal(read.nativeSessionId, null)
      assert.equal(read.images, undefined)
      assert.deepEqual(read.codexModel, primary)
    }
    for (const input of [...reads, ...writes]) assert.doesNotMatch(input.prompt, /private-base-document|aw-pipeline-|data:image/)
    const fusion = data(writes[2].prompt)
    assert.deepEqual(fusion.reviews.code, code)
    assert.deepEqual(fusion.candidates.map((entry: {slot: string}) => entry.slot), ['A', 'B'])
    const review = data(reads[1].prompt)
    assert.equal(review.goal, body.goal)
    assert.deepEqual(review.materials.map((entry: {slot: string}) => entry.slot), slots)
    for (const slot of slots) assert.deepEqual(Object.keys(review.layouts[slot]), ['desktop'])
    assert.deepEqual(review.layouts.A.desktop.issues, [{kind: 'small', count: 1}])
    assert.deepEqual(review.layouts.B.desktop.issues, [])
    assert.deepEqual(review.layouts.C.desktop.issues, [])
    assert.doesNotMatch(reads[1].prompt, /390×610|\bphone\b|手机/)
    const instruction = data(writes[3].prompt)
    assert.match(instruction.request, /1100×720.*12px/)
    assert.doesNotMatch(instruction.request, /手机|390×610/)
    assert.deepEqual(instruction.files.map((file: {content: string}) => file.content).sort(), [component('A'), style('A')].sort())
    const response = await app.inject(base + '/preview')
    assert.equal(response.statusCode, 200, response.body)
    const {recommendation, versions, competitionId, items} = response.json<PreviewResponse>()
    assert.ok(versions && recommendation)
    assert.equal(recommendation.choice, 'A')
    assert.equal(recommendation.size, 'layout')
    assert.equal(recommendation.runId, previewVersion(items))
    assert.equal(versions.adopted, undefined)
    assert.equal(versions.proposed, 'A')
    assert.equal(versions.iterations.length, 1)
    const item = versions.iterations[0]
    assert.equal(item.baseId, 'A')
    assert.equal(item.status, 'succeeded', item.error ?? '')
    assert.equal(item.layout?.verdict, 'better')
    assert.ok(item.check?.ok)
    const measure = (patch: Record<string, unknown> = {}) => app.inject({method: 'POST',
      url: base + '/preview/versions/layout', payload: {competitionId, expectedVersion: recommendation.runId,
        revision: versions.revision, baseId: item.baseId, iterationId: item.id, ...patch}})
    for (const patch of [{baseId: 'B'}, {revision: 0}, {iterationId: undefined}, {iterationId: randomUUID()}]) {
      assert.equal((await measure(patch)).statusCode, 409)
    }
    const checked = await measure()
    assert.equal(checked.statusCode, 200, checked.body)
    const answer = checked.json<{report: {fingerprint: string}; versions: WebVersions}>()
    assert.equal(answer.report.fingerprint, '')
    assert.equal(answer.versions.adopted, undefined)
    assert.equal(answer.versions.revision, versions.revision)
    assert.deepEqual(answer.versions.iterations[0].layout, answer.report)
    assert.equal(order.length, 6)
    const adopt = await app.inject({method: 'POST', url: base + '/preview/versions/adopt',
      payload: {competitionId, expectedVersion: recommendation.runId, revision: versions.revision, choice: item.id}})
    assert.equal(adopt.statusCode, 200, adopt.body)
    assert.equal(adopt.json<{versions: WebVersions}>().versions.adopted, item.id)
    await replay()
    assert.equal(order.length, 6)
    const round = store.competitions.get(taskId)!
    assert.equal(round.merge, undefined)
    assert.equal(round.review, undefined)
    assert.equal(await git('rev-parse', 'HEAD'), head)
    assert.equal(await git('status', '--porcelain'), '')
  })

test('在融合阶段停止完整协作会取消 C，保留两版且不再发起推荐或优化', {timeout: 240_000}, async t => {
  const {app, start, post, store, order, cancelled} = await fixture(t, true)
  const {taskId, base, waitFor} = await start()
  const current = await waitFor(() => order.includes('C'))
  assert.equal(current.stage, 'fusing', current.message)
  const stop = await app.inject({method: 'POST', url: base + '/automatic/cancel', payload: {}})
  assert.equal(stop.statusCode, 200, stop.body)
  assert.equal((await waitFor()).stage, 'cancelled')
  assert.deepEqual(cancelled, ['C'])
  const round = store.competitions.get(taskId)!
  assert.equal(round.fusion?.status, 'cancelled')
  assert.deepEqual(round.candidates.slice(0, 2).map(c => c.executions[0].status), ['succeeded', 'succeeded'])
  assert.equal((await post()).json().taskId, taskId)
  assert.deepEqual(order.slice(2), ['compare', 'C'])
})
