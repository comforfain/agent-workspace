import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { Competition } from '../server/competition-store.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import type { MergeOperation, MergePreview, MergeReceipt } from '../shared/merge.ts'

type Result = { competition: Competition & { merge?: MergeReceipt } }
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

test('本地合并和回退需分别确认，保护用户改动并以真实 Git 历史验证结果', { timeout: 120_000 }, async t => {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(path.join(parent, 'aw-merge-'))
  const project = path.join(root, 'repo')
  const dataDir = path.join(root, 'data')
  const desktopRoot = path.join(root, 'desktop')
  const execute = promisify(execFile)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await execute('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args,
  ], {
    cwd: project, windowsHide: true,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'), GIT_ALLOW_PROTOCOL: '' },
  })).stdout.trim()
  const head = () => git('rev-parse', 'HEAD')
  const tree = () => git('rev-parse', 'HEAD^{tree}')
  const clean = async () => assert.equal(await git('status', '--porcelain', '--untracked-files=all'), '')
  const note = (cwd = project) => path.join(cwd, 'note.txt')
  const obsolete = path.join(project, 'obsolete.txt')
  const modulePath = 'add.mjs'
  const moduleFile = path.join(project, modulePath)
  const codeA = 'export function add(a, b) { return a + b }\n'
  const workspaces = new Map<string, string>()
  const calls: string[] = []
  const runtime = { name: 'fixture', installed: true, version: 'test' }
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime },
    startRun() { throw new Error('合并和回退无需原生会话') },
    startWrite({ cwd }) {
      const slot = workspaces.get(cwd)
      assert.ok(slot && path.relative(desktopRoot, cwd).split(path.sep).length === 2)
      calls.push(slot)
      const done = (async () => {
        await writeFile(path.join(cwd, modulePath), slot === 'A' ? codeA : 'export const add = (a, b) => b + a\n')
        await writeFile(note(cwd), 'candidate ' + slot + '\n')
        if (slot === 'A') await unlink(path.join(cwd, 'obsolete.txt'))
        return { ok: true, cancelled: false }
      })()
      return { done, cancel() {} }
    },
  })
  async function open() {
    const store = new Store(path.join(dataDir, 'workspace.sqlite'))
    try {
      const app = await createApp({ store, defaultProjectPath: project, dataDir, desktopRoot, agents })
      app.addHook('onClose', async () => store.close())
      return app
    } catch (error) { store.close(); throw error }
  }
  let app: Awaited<ReturnType<typeof open>>
  t.after(async () => {
    await app?.close()
    assert.equal(path.dirname(await realpath(root)), parent)
    assert.ok(path.basename(root).startsWith('aw-merge-'))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  await mkdir(project)
  await git('init', '-b', 'main')
  await git('config', '--local', 'user.name', 'Workspace QA')
  await git('config', '--local', 'user.email', 'qa@localhost')
  await git('config', '--local', 'core.autocrlf', 'false')
  await git('config', '--local', 'commit.gpgSign', 'false')
  await writeFile(note(), 'baseline\n')
  await writeFile(obsolete, 'obsolete\n')
  await git('add', '--', 'note.txt', 'obsolete.txt')
  await git('commit', '-m', 'base')
  const baseHead = await head()
  const baseTree = await tree()
  app = await open()
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload })
  const projectId = (await app.inject('/api/state')).json().projects[0].id
  const created = await post('/api/projects/' + projectId + '/tasks', {
    title: '测试本地合并', goal: '实现加法并清理说明', acceptance: 'add 返回两数之和',
  })
  assert.equal(created.statusCode, 201, created.body)
  const base = '/api/tasks/' + created.json<Task>().id
  const approved = await post(base + '/approve', {})
  assert.equal(approved.statusCode, 200, approved.body)
  const task = approved.json<Task>()
  for (const workspace of task.workspaces) {
    assert.equal(workspace.path, path.join(desktopRoot, 'agent-workspace-' + task.id + '-' + workspace.slot, 'repo'))
    workspaces.set(workspace.path, workspace.slot)
  }
  const a = task.workspaces.find(workspace => workspace.slot === 'A')!.path
  const current = async () => (await app.inject(base + '/competition')).json<Result>().competition
  const listedOutcome = async () => {
    const response = await app.inject('/api/projects/' + projectId + '/tasks')
    assert.equal(response.statusCode, 200, response.body)
    return response.json<{tasks: {id: string; outcome?: string}[]}>().tasks.find(item => item.id === task.id)?.outcome
  }
  const started = await post(base + '/competition', { confirmWrite: true })
  assert.equal(started.statusCode, 202, started.body)
  const competitionId = started.json<Result>().competition.id
  for (let i = 0; i < 300 && !(await current()).finishedAt; i++) await delay(50)
  assert.equal((await current()).status, 'succeeded')
  const suite = { modulePath, exportName: 'add', cases: [{ name: '两数相加', args: [2, 3], expected: 5 }] }
  async function verifyAndSelect(expectedRunId: string | null) {
    const tested = await post(base + '/acceptance', { competitionId, expectedRunId, suite, confirmRun: true })
    assert.equal(tested.statusCode, 200, tested.body)
    const run = tested.json<Result>().competition.acceptance!
    const selected = await post(base + '/review', { competitionId, expectedRunId: run.id, expectedReviewId: null, choice: 'A' })
    assert.equal(selected.statusCode, 200, selected.body)
    const review = selected.json<Result>().competition.review!
    assert.equal(review.choice, 'A')
    assert.equal(review.snapshotHash, run.lanes.find(lane => lane.slot === 'A')?.snapshot?.hash)
    return review
  }
  const previewUrl = base + '/merge/preview'
  async function preview(operation: MergeOperation, reviewId: string, conflict = false) {
    const response = await post(previewUrl, { operation, reviewId })
    assert.equal(response.statusCode, 200, response.body)
    const value = response.json<{ preview: MergePreview }>().preview
    assert.equal(value.reviewId, reviewId)
    assert.equal(value.operation, operation)
    if (conflict) {
      assert.equal(value.id, null)
      assert.ok(value.conflicts.length)
    } else {
      assert.deepEqual(value.conflicts, [])
      assert.ok(value.id)
      assert.equal(value.branch, 'main')
      assert.equal(value.head, await head())
      assert.equal(value.baseCommit, baseHead)
    }
    return value
  }
  const confirm = (p: MergePreview, override: Record<string, unknown> = {}) => post(base + '/merge/confirm', {
    operation: p.operation, reviewId: p.reviewId, previewId: p.id, expectedHead: p.head, confirm: true, ...override,
  })
  async function baseline() {
    assert.equal(await head(), baseHead)
    assert.equal(await tree(), baseTree)
    await clean()
    assert.equal(await readFile(note(), 'utf8'), 'baseline\n')
    assert.equal(await readFile(obsolete, 'utf8'), 'obsolete\n')
    await assert.rejects(readFile(moduleFile), { code: 'ENOENT' })
  }

  // 相同字节通过复测后也必须重新审批，不能复用旧预览。
  const first = await verifyAndSelect(null)
  const old = await preview('merge', first.id)
  assert.equal(await listedOutcome(), 'reviewed', '选版和预览都没有写入原项目')
  await baseline()
  const review = await verifyAndSelect(first.runId)
  const approvedCandidate = (await current()).candidates.find(c => c.id === review.candidateId)!
  assert.equal((await post(base + '/result-merge/preview', {operation: 'merge', taskId: task.id, mode: 'competition',
    candidateId: approvedCandidate.id, executionId: approvedCandidate.executions.at(-1)!.id, snapshotHash: review.snapshotHash})).statusCode,
    409, '有验收记录时不能走无验收的采用入口')
  assert.notEqual(first.id, review.id)
  assert.equal(first.snapshotHash, review.snapshotHash)
  assert.equal((await post(previewUrl, { operation: 'merge', reviewId: first.id })).statusCode, 409)
  assert.equal((await confirm(old)).statusCode, 409)
  assert.equal((await confirm(old, { reviewId: review.id })).statusCode, 409)
  const inspect = () => preview('merge', review.id)
  const plan = await inspect()
  assert.equal(plan.snapshotHash, review.snapshotHash)
  assert.deepEqual(plan.files.map(f => [f.path, f.status]).sort(), [
    ['add.mjs', 'added'], ['note.txt', 'modified'], ['obsolete.txt', 'deleted'],
  ])
  const changed = plan.files.find(file => file.path === 'note.txt')!
  assert.equal(changed.before?.sha256, sha256('baseline\n'))
  assert.equal(changed.after?.sha256, sha256('candidate A\n'))
  assert.match(changed.patch, /candidate A/)
  assert.equal((await confirm(plan, { path: project })).statusCode, 400)
  assert.equal((await confirm(plan, { confirm: false })).statusCode, 400)
  assert.equal((await confirm(plan, { expectedHead: '0'.repeat(baseHead.length) })).statusCode, 409)
  assert.equal((await confirm(plan)).statusCode, 409)
  await baseline()

  const expiring = await inspect()
  const time = t.mock.method(Date, 'now', () => Date.parse(expiring.expiresAt!) + 1)
  try { assert.equal((await confirm(expiring)).statusCode, 409) }
  finally { time.mock.restore() }
  const fromOldProcess = await inspect()
  await app.close()
  app = await open()
  assert.equal((await confirm(fromOldProcess)).statusCode, 409)
  await baseline()

  // 预览并不锁住磁盘。确认前对候选副文件、目标分支和用户编辑分别复核。
  const edited = await inspect()
  await writeFile(note(a), 'changed after review\n')
  assert.equal((await confirm(edited)).statusCode, 409)
  assert.equal(await readFile(note(a), 'utf8'), 'changed after review\n')
  await writeFile(note(a), 'candidate A\n')
  const switched = await inspect()
  await git('switch', '-c', 'same-head')
  assert.equal(await head(), baseHead)
  assert.equal((await confirm(switched)).statusCode, 409)
  assert.equal(await git('branch', '--show-current'), 'same-head')
  await git('switch', 'main')
  const dirty = await inspect()
  await writeFile(note(), 'user edit\n')
  assert.equal((await confirm(dirty)).statusCode, 409)
  await preview('merge', review.id, true)
  assert.equal(await readFile(note(), 'utf8'), 'user edit\n')
  await writeFile(note(), 'baseline\n')
  await baseline()

  const ready = await inspect()
  const requests = await Promise.all([confirm(ready), confirm(ready)])
  assert.deepEqual(requests.map(r => r.statusCode).sort(), [200, 409], requests.map(r => r.body).join('\n'))
  const merged = requests.find(r => r.statusCode === 200)!.json<Result>().competition
  const commit = await head()
  assert.equal(merged.workflow, 'merged')
  assert.equal(merged.merge?.status, 'merged')
  assert.equal(merged.merge.mergeCommit, commit)
  assert.equal(merged.merge.rollbackCommit, null)
  assert.equal(await listedOutcome(), 'merged')
  assert.deepEqual((await app.inject(base + '/result-merge')).json(), {}, '已验收的合并记录不冒充直接采用')
  assert.equal(await git('rev-list', '--parents', '-1', 'HEAD'), commit + ' ' + baseHead)
  assert.equal(await git('branch', '--show-current'), 'main')
  await clean()
  assert.equal(await readFile(moduleFile, 'utf8'), codeA)
  assert.equal(await readFile(note(), 'utf8'), 'candidate A\n')
  await assert.rejects(readFile(obsolete), { code: 'ENOENT' })
  assert.equal((await confirm(ready)).statusCode, 409)
  await app.close()
  app = await open()
  assert.deepEqual((await current()).merge, merged.merge)
  assert.equal((await current()).workflow, 'merged')
  assert.equal((await post(base + '/handoffs', { target: 'both', text: '禁止变更', expectedRevision: 0 })).statusCode, 409)
  assert.equal((await post(base + '/review', { competitionId, expectedRunId: review.runId,
    expectedReviewId: review.id, choice: 'defer' })).statusCode, 409)
  assert.equal((await post(base + '/acceptance', { competitionId, confirmRun: true, expectedRunId: review.runId, suite })).statusCode, 409)
  assert.equal((await post(previewUrl, { operation: 'merge', reviewId: review.id })).statusCode, 409)

  const undo = await preview('rollback', review.id)
  assert.equal(undo.head, commit)
  assert.equal(await head(), commit)
  await clean()
  await writeFile(obsolete, 'recreated by user\n')
  const collision = await preview('rollback', review.id, true)
  assert.match(collision.conflicts.join(' '), /obsolete\.txt.*同名/)
  assert.equal(await readFile(obsolete, 'utf8'), 'recreated by user\n')
  await unlink(obsolete)
  await writeFile(note(), 'new work after merge\n')
  assert.equal((await confirm(undo)).statusCode, 409)
  await preview('rollback', review.id, true)
  assert.equal(await readFile(note(), 'utf8'), 'new work after merge\n')
  assert.equal(await head(), commit)
  await writeFile(note(), 'candidate A\n')
  // 回退只依赖合并记录与受审快照，不能将后来在候选目录里的编辑带入项目。
  await writeFile(note(a), 'next iteration\n')
  const rollback = await preview('rollback', review.id)
  const reverted = await confirm(rollback)
  assert.equal(reverted.statusCode, 200, reverted.body)
  const restored = reverted.json<Result>().competition
  const reverse = await head()
  assert.equal(restored.workflow, 'rolled_back')
  assert.equal(restored.merge?.status, 'rolled_back')
  assert.equal(restored.merge.mergeCommit, commit)
  assert.equal(restored.merge.rollbackCommit, reverse)
  assert.equal(await git('rev-list', '--parents', '-1', 'HEAD'), reverse + ' ' + commit)
  assert.equal(await tree(), baseTree)
  assert.equal(await readFile(note(a), 'utf8'), 'next iteration\n')
  await clean()
  assert.equal(await readFile(note(), 'utf8'), 'baseline\n')
  assert.equal(await readFile(obsolete, 'utf8'), 'obsolete\n')
  await assert.rejects(readFile(moduleFile), { code: 'ENOENT' })
  assert.equal((await confirm(rollback)).statusCode, 409)
  await app.close()
  app = await open()
  assert.deepEqual((await current()).merge, restored.merge)
  assert.equal((await current()).workflow, 'rolled_back')
  assert.equal(await listedOutcome(), 'rolled_back', '重启后列表保留撤销记录')
  assert.equal((await post(previewUrl, { operation: 'rollback', reviewId: review.id })).statusCode, 409)
  assert.equal(await head(), reverse)
  assert.deepEqual(calls.sort(), ['A', 'B'])
})
