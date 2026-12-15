import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { runAcceptance } from '../server/acceptance.ts'
import { createApp } from '../server/app.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexRun } from '../server/native.ts'
import { readPreviewSource } from '../server/preview-source.ts'
import { Store } from '../server/store.ts'
import { desktopPlan, ensureWorktree } from '../server/worktrees.ts'
import { previewVersion } from '../shared/preview.ts'

const valid = { choice: 'A', reason: '返回原始字符串，符合目标。', caution: '需复核输入类型边界。' }
const runtime = { name: 'fixture', installed: true, version: 'test' }
const visualPrepare = '/preview/visual/prepare'
const visualAdvice = '/preview/visual/advice'
const captureBytes = (slot: string) => Buffer.from('offline-image-' + slot)

async function fixture(t: TestContext, preview?: 'ready' | 'partial' | 'visual') {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-ai-'))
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
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], { cwd: project, windowsHide: true, env: { ...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } })).stdout.trim()
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(join(project, 'unchanged.md'), 'private-unmodified-document')
  await writeFile(join(project, 'keep.mjs'), 'export const keep = () => 0\n')
  if (preview) await writeFile(join(project, 'theme.css'), '.private-unmodified-style { display: block }')
  await git('add', '--all')
  await git('commit', '-m', 'base')
  const head = await git('rev-parse', 'HEAD')
  const projectId = store.addProject(project).id
  const id = store.tasks.create(projectId, 'hidden-title', '原样返回输入', '支持中文', head, 'main').id
  store.tasks.claim(id)
  const workspaces = (['A', 'B'] as const).map(slot => ({ slot, ...desktopPlan(desktopRoot, id, project, slot) }))
  for (const workspace of workspaces) {
    await ensureWorktree(project, head, workspace)
    const code = workspace.slot === 'A' ? 's => s' : 's => s + 1'
    await writeFile(join(workspace.path, 'keep.mjs'), 'export const keep = ' + code + '\n')
    if (preview === 'visual') {
      await writeFile(join(workspace.path, 'Preview.tsx'),
        'import "./page.css";export default function Preview(){return <h1>示例 ' + workspace.slot + '</h1>}')
      await writeFile(join(workspace.path, 'page.css'), 'h1 { color: green }')
    } else if (preview) {
      await writeFile(join(workspace.path, 'index.html'),
        '<!doctype html><link rel="stylesheet" href="theme.css"><h1>示例 ' + workspace.slot + '</h1><img src="icon.gif">')
      await writeFile(join(workspace.path, 'icon.gif'), Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'))
    }
  }
  const task = store.tasks.finish(id, workspaces)
  store.tasks.saveHandoff(id, 'A', 'private-handoff', 0, dataDir)
  const round = store.competitions.create(id)
  const extraFiles = preview === 'visual' ? ['Preview.tsx', 'page.css'] : preview ? ['index.html', 'icon.gif'] : []
  for (const candidate of round.candidates) {
    assert.ok(store.competitions.saveExecution(round.id, { ...candidate.executions[0],
      status: preview === 'partial' && candidate.slot === 'B' ? 'failed' : 'succeeded',
      finishedAt: new Date().toISOString(), summary: 'history-summary',
      nativeSessionId: 'secret-session-id', commands: [{ command: 'old-command', exitCode: 0 }],
      files: [{ path: 'keep.mjs', status: 'modified', patch: 'old-patch' },
        ...extraFiles.map(path => ({ path, status: 'added' as const, patch: 'old-patch' }))],
    }))
  }
  store.competitions.finish(round)
  const suite = { modulePath: 'keep.mjs', exportName: 'keep',
    cases: [{ name: 'hidden-test', args: ['hidden-value'], expected: 'hidden-value' }] }
  let expectedRunId: string | null = null
  const verify = async () => {
    const { run, snapshots } = await runAcceptance(task, project, dataDir, suite, round.candidates, desktopRoot)
    assert.deepEqual(run.lanes.map(l => l.passed), [1, 0])
    assert.ok(store.competitions.saveAcceptance(round.id, expectedRunId, run, snapshots))
    expectedRunId = run.id
    return { confirm: true, competitionId: round.id, expectedRunId: run.id }
  }
  const input = preview ? { confirm: true, competitionId: round.id, expectedRunId: null } : await verify()
  const previewInput = async () => {
    const record = store.competitions.get(id)!
    const items = await Promise.all(record.candidates.map(candidate =>
      readPreviewSource(task, project, dataDir, desktopRoot, record, candidate.id)))
    const expectedVersion = previewVersion(items)
    assert.ok(expectedVersion)
    return { confirm: true, competitionId: round.id, expectedVersion }
  }
  const calls: Parameters<typeof startCodexRun>[0][] = []
  const controls = {
    answer: JSON.stringify(valid), hold: false, tool: false, cancelled: 0, empty: false,
    started: Promise.withResolvers<void>(), finish: () => {},
  }
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime }, codexModel: { model: 'test-advisor', reasoningEffort: 'low' },
    startWrite() { throw new Error('评审不允许启动写入') },
    startRun(request) {
      controls.empty = readdirSync(request.cwd).length === 0
      calls.push(request)
      const deferred = Promise.withResolvers<{ok: boolean; cancelled: boolean}>()
      controls.finish = () => {
        if (controls.tool) request.onEvent({ kind: 'tool', text: 'forbidden' })
        request.onEvent({ kind: 'assistant', text: controls.answer })
        deferred.resolve({ ok: true, cancelled: false })
      }
      controls.started.resolve()
      if (!controls.hold) queueMicrotask(controls.finish)
      return { done: deferred.promise, cancel() { controls.cancelled++; deferred.resolve({ ok: false, cancelled: true }) } }
    },
  })
  // 保留实际快照和隔离首帧，只替换浏览器截屏与原生模型传输。
  const captures: {size: string; slots: string[]}[] = []
  app = await createApp({ store, defaultProjectPath: project, agents, dataDir, desktopRoot,
    async visualCapture(sources, size, signal) {
      signal.throwIfAborted()
      captures.push({size, slots: sources.map(source => source.slot)})
      return sources.map(source => {
        assert.ok(source.html.includes('<h1>示例 ' + source.slot + '</h1>'))
        assert.match(source.styles['component.css'], /color: green/)
        return captureBytes(source.slot)
      })
    },
  })
  const path = '/api/tasks/' + id
  const post = (payload: Record<string, unknown> = input, suffix = '/advice') =>
    app.inject({ method: 'POST', url: path + suffix, payload })
  return { app, git, store, controls, calls, captures, post, input, project, workspaces, head, id, verify, previewInput }
}

test('视觉评审先展示两版首帧，确认后按原顺序发送同一对图片，授权不可复用', { timeout: 60_000 }, async t => {
  const { store, id, controls, post, previewInput, captures, calls } = await fixture(t, 'visual')
  const initial = store.competitions.get(id)
  const { competitionId, expectedVersion } = await previewInput()
  const input = { competitionId, expectedVersion }
  const prepare = { ...input, size: 'phone' }
  assert.equal((await post({ ...prepare, size: 'other' }, visualPrepare)).statusCode, 400)
  assert.equal((await post({ ...prepare, path: 'local.png' }, visualPrepare)).statusCode, 400)
  assert.equal(captures.length, 0)
  const response = await post(prepare, visualPrepare)
  assert.equal(response.statusCode, 200, response.body)
  const prepared = response.json()
  assert.equal(prepared.version, expectedVersion)
  assert.equal(prepared.goal, '原样返回输入')
  assert.equal(prepared.size, 'phone')
  assert.ok(typeof prepared.token === 'string' && prepared.token.length > 0)
  assert.ok(Number.isFinite(prepared.expiresAt) && prepared.expiresAt > Date.now())
  const slots = ['A', 'B']
  assert.deepEqual(prepared.images, slots.map(slot => ({slot, src: 'data:image/png;base64,' + captureBytes(slot).toString('base64')})))
  assert.deepEqual(captures, [{size: 'phone', slots}])
  assert.equal(calls.length, 0)
  const confirm = { ...input, token: prepared.token, confirmImages: true }
  assert.equal((await post({ ...confirm, confirmImages: false }, visualAdvice)).statusCode, 400)
  assert.equal((await post({ ...confirm, images: ['other.png'] }, visualAdvice)).statusCode, 400)
  assert.equal(calls.length, 0)
  const answer = { choice: 'B', reason: '标题更醒目。', caution: '这里只看了手机首屏。' }
  controls.answer = JSON.stringify(answer)
  const result = await post(confirm, visualAdvice)
  assert.equal(result.statusCode, 200, result.body)
  assert.deepEqual(result.json(), {advice: {...answer, runId: expectedVersion, model: 'test-advisor'}})
  const [request] = calls
  assert.equal(request.nativeSessionId, null)
  assert.ok(controls.empty && !existsSync(request.cwd))
  assert.deepEqual(request.images, slots.map(captureBytes))
  assert.match(request.prompt, /原样返回输入/)
  assert.match(request.prompt, /手机|phone|390/)
  assert.match(request.prompt, /A[\s\S]*B/)
  assert.doesNotMatch(request.prompt, /支持中文|hidden-|private-|aw-ai-|secret-session|history-summary|old-patch|old-command|data:image|keep\.mjs|Preview\.tsx|page\.css|<h1>|示例 [AB]|color: green/)
  assert.ok(!request.prompt.includes(prepared.token) && !request.prompt.includes(expectedVersion))
  const replay = await post(confirm, visualAdvice)
  assert.ok(replay.statusCode >= 400 && replay.statusCode < 500, replay.body)
  assert.equal(calls.length, 1)
  assert.equal(captures.length, 1)
  assert.deepEqual(store.competitions.get(id), initial)
  assert.deepEqual(store.listSessions(), [])
})

test('截图确认前工作区内容变化，即使画面相同也不发送，不能用旧版本重新准备', { timeout: 60_000 }, async t => {
  const { post, previewInput, workspaces, captures, calls } = await fixture(t, 'visual')
  const { competitionId, expectedVersion } = await previewInput()
  const input = { competitionId, expectedVersion, size: 'desktop' }
  const response = await post(input, visualPrepare)
  assert.equal(response.statusCode, 200, response.body)
  const { token } = response.json()
  await writeFile(join(workspaces[1].path, 'keep.mjs'), 'export const keep = () => 42')
  const stale = await post({ competitionId, expectedVersion, token, confirmImages: true }, visualAdvice)
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal((await post(input, visualPrepare)).statusCode, 409)
  assert.deepEqual(captures, [{size: 'desktop', slots: ['A', 'B']}])
  assert.equal(calls.length, 0)
})

test('网页点评只发送当前文本补丁，不产生分数、验收、审批或合并授权', { timeout: 60_000 }, async t => {
  const { store, calls, captures, post, previewInput, controls, id, verify, git, head } = await fixture(t, 'ready')
  const initial = store.competitions.get(id)
  const input = await previewInput()
  const send = (payload: Record<string, unknown> = input) => post(payload, '/preview/advice')
  assert.equal((await send({ ...input, confirm: false })).statusCode, 400)
  assert.equal((await send({ ...input, agentId: 'other' })).statusCode, 400)
  assert.equal((await send({ ...input, competitionId: 'other' })).statusCode, 409)
  assert.equal((await send({ ...input, expectedVersion: 'old' })).statusCode, 409)
  const review = { confirm: true, competitionId: input.competitionId, expectedRunId: input.expectedVersion }
  assert.equal((await send(review)).statusCode, 400)
  assert.equal((await post(review)).statusCode, 409)
  assert.equal(calls.length, 0)
  const answer = { choice: 'B', reason: '标题结构清晰。', caution: '请人工核查窄屏布局。' }
  controls.answer = JSON.stringify(answer)
  const response = await send()
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(response.json(), { advice: { ...answer, runId: input.expectedVersion, model: 'test-advisor' } })
  const [request] = calls
  assert.equal(request.nativeSessionId, null)
  assert.ok(controls.empty && !existsSync(request.cwd))
  assert.match(request.prompt, /未提供截图.*严禁虚构分数/)
  assert.doesNotMatch(request.prompt, /private-|hidden-|history-summary|secret-session|aw-ai-|old-patch|old-command|data:image|R0lGODlh/)
  const sent = JSON.parse(request.prompt.split('\n').at(-1)!)
  assert.deepEqual(Object.keys(sent).sort(), ['acceptance', 'candidates', 'goal'])
  assert.deepEqual(sent.candidates.map((item: { slot: string }) => item.slot), ['A', 'B'])
  for (const candidate of sent.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ['files', 'slot'])
    assert.deepEqual(candidate.files.map((file: { path: string }) => file.path), ['index.html', 'keep.mjs'])
    assert.ok(candidate.files[0].patch.includes('<h1>示例 ' + candidate.slot + '</h1>'))
  }
  assert.equal((await post({ ...review, choice: 'B' }, '/review')).statusCode, 409)
  controls.answer = JSON.stringify({ ...answer, choice: 'C' })
  assert.equal((await send()).statusCode, 502)
  controls.answer = JSON.stringify({ ...answer, choice: null })
  assert.equal((await send()).json().advice.choice, null)
  assert.deepEqual(store.competitions.get(id), initial)
  assert.deepEqual(store.listSessions(), [])
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
  await verify()
  assert.equal((await send()).statusCode, 409)
  assert.equal((await post({competitionId: input.competitionId, expectedVersion: input.expectedVersion, size: 'phone'}, visualPrepare)).statusCode, 409)
  assert.equal(captures.length, 0)
  assert.equal(calls.length, 3)
})

test('网页点评核对完整快照，拦截敏感内容和内嵌图片，丢弃评审期间漂移的结果', { timeout: 60_000 }, async t => {
  const { store, calls, post, previewInput, controls, workspaces, id } = await fixture(t, 'ready')
  const initial = store.competitions.get(id)
  const send = (payload: Record<string, unknown>) => post(payload, '/preview/advice')
  const page = join(workspaces[0].path, 'index.html')
  const old = await previewInput()
  await writeFile(page, '<p>api_key=private-key-value</p>')
  assert.equal((await send(old)).statusCode, 409)
  assert.match((await send(await previewInput())).body, /敏感/)
  await writeFile(page, '<img src="data:image/png;base64,AAAA">')
  assert.match((await send(await previewInput())).body, /内嵌图片/)
  assert.equal(calls.length, 0)
  await writeFile(page, '<p>新页面</p>')
  const input = await previewInput()
  controls.hold = true
  const pending = send(input).then(result => result)
  await controls.started.promise
  assert.equal((await send(input)).statusCode, 409)
  await writeFile(join(workspaces[1].path, 'keep.mjs'), 'export const keep = () => 2')
  controls.finish()
  assert.equal((await pending).statusCode, 409)
  assert.equal(calls.length, 1)
  assert.ok(!existsSync(calls[0].cwd))
  assert.deepEqual(store.competitions.get(id), initial)
})

test('部分执行失败时即使页面可预览也不启动网页点评', { timeout: 60_000 }, async t => {
  const { calls, captures, post, previewInput } = await fixture(t, 'partial')
  const input = await previewInput()
  assert.equal((await post(input, '/preview/advice')).statusCode, 409)
  assert.equal((await post({competitionId: input.competitionId, expectedVersion: input.expectedVersion, size: 'phone'}, visualPrepare)).statusCode, 409)
  assert.equal(captures.length, 0)
  assert.equal(calls.length, 0)
})

test('只读建议只发送经校验的当前补丁和分数，不持久化选择，拒绝替换模型或使用旧轮次', { timeout: 60_000 }, async t => {
  const { git, store, calls, post, input, project, workspaces, controls, head, id } = await fixture(t)
  const initial = store.competitions.get(id)
  assert.equal((await post({ ...input, confirm: false })).statusCode, 400)
  assert.equal((await post({ ...input, model: 'unexpected' })).statusCode, 400)
  assert.equal((await post({ ...input, expectedRunId: 'old' })).statusCode, 409)
  assert.equal((await post({ ...input, competitionId: 'other' })).statusCode, 409)
  assert.equal(calls.length, 0)
  const response = await post()
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(response.json(), { advice: { ...valid, runId: input.expectedRunId, model: 'test-advisor' } })
  const [request] = calls
  assert.equal(request.nativeSessionId, null)
  assert.equal(request.codexModel?.model, 'test-advisor')
  assert.ok(controls.empty && !existsSync(request.cwd))
  assert.notEqual(request.cwd, project)
  assert.ok(!workspaces.some(w => w.path === request.cwd))
  assert.match(request.prompt, /不运行命令/)
  const sent = JSON.parse(request.prompt.split('\n').at(-1)!)
  assert.equal(sent.goal, '原样返回输入')
  assert.equal(sent.acceptance, '支持中文')
  assert.deepEqual(sent.candidates.map((item: { slot: string; passed: number; total: number }) =>
    [item.slot, item.passed, item.total]), [['A', 1, 1], ['B', 0, 1]])
  assert.match(sent.candidates[0].files[0].patch, /\+export const keep = s => s/)
  assert.doesNotMatch(request.prompt, /private-|hidden-|history-summary|secret-session|aw-ai-|old-patch|old-command/)
  assert.deepEqual(store.competitions.get(id), initial)
  assert.deepEqual(store.listSessions(), [])
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
  controls.answer = JSON.stringify({ ...valid, choice: null })
  assert.equal((await post()).json().advice.choice, null)
  controls.answer = JSON.stringify({ ...valid, choice: 'B' })
  assert.equal((await post()).statusCode, 502)
  controls.answer = '我推荐 A'
  assert.equal((await post()).statusCode, 502)
  controls.tool = true
  assert.equal((await post()).statusCode, 502)
  assert.equal(controls.cancelled, 1)
  assert.deepEqual(store.competitions.get(id), initial)
  assert.equal(new Set(calls.map(c => c.cwd)).size, calls.length)
  assert.ok(calls.every(c => !existsSync(c.cwd)))
  controls.tool = false
  controls.hold = true
  controls.started = Promise.withResolvers<void>()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timeout = post().then(result => result)
  await controls.started.promise
  t.mock.timers.tick(120_001)
  assert.equal((await timeout).statusCode, 504)
  t.mock.timers.reset()
  assert.equal(controls.cancelled, 2)
  assert.ok(!existsSync(calls.at(-1)!.cwd))
})

test('评审独占任务和项目路径，工作台关闭会取消模型并清理临时目录', { timeout: 60_000 }, async t => {
  const { app, controls, post, input, calls } = await fixture(t)
  controls.hold = true
  const pending = post().then(result => result)
  await controls.started.promise
  assert.equal((await post()).statusCode, 409)
  const review = await post({ competitionId: input.competitionId, expectedRunId: input.expectedRunId, choice: 'defer' }, '/review')
  assert.equal(review.statusCode, 409)
  assert.equal(calls.length, 1)
  assert.ok(existsSync(calls[0].cwd))
  await app.close()
  assert.equal((await pending).statusCode, 409)
  assert.equal(controls.cancelled, 1)
  assert.ok(!existsSync(calls[0].cwd))
})

test('候选漂移、敏感路径或已存在中断回执时禁止发起评审', { timeout: 60_000 }, async t => {
  const { post, verify, calls, workspaces, git, head, id } = await fixture(t)
  const first = workspaces[0].path
  await writeFile(join(first, 'additional.txt'), 'new change')
  assert.equal((await post()).statusCode, 409)
  await writeFile(join(first, '.env.local'), 'private-configuration')
  const current = await verify()
  const privateResponse = await post(current)
  assert.equal(privateResponse.statusCode, 409)
  assert.match(privateResponse.body, /敏感/)
  await git('update-ref', 'refs/agent-workspace/' + id + '/pending', head)
  const interrupted = await post(current)
  assert.equal(interrupted.statusCode, 409)
  assert.doesNotMatch(interrupted.body, /敏感/)
  assert.equal(calls.length, 0)
})
