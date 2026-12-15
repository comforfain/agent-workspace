import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../server/app.ts'
import type { Competition } from '../server/competition-store.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import { git } from '../server/worktrees.ts'
import type { MergeOperation, MergePreview } from '../shared/merge.ts'
import type { PreviewResponse } from '../shared/preview.ts'

test('自动转换换行时采用 B 后重启，撤销应保留用户编辑并精确还原纯 LF 和混合换行', {timeout: 120_000}, async t => {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-mixed-'))
  const project = join(temp.path, 'repo'), dataDir = join(temp.path, 'data'), desktopRoot = join(temp.path, 'work')
  let app: Awaited<ReturnType<typeof createApp>>
  t.after(async () => { await app?.close(); await temp.remove() })
  await mkdir(project)
  const run = (...args: string[]) => git(project, args, ['-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost'])
  await run('init', '-b', 'main')
  await run('config', 'core.autocrlf', 'true')
  await run('config', 'core.safecrlf', 'false')
  const names = ['plain.py', 'mixed.html']
  // 工作区原文保留 405 个 LF 和一个位于中间的 CRLF，两个基准 blob 都只有 LF。
  const original = ['# 原始说明\nprint("hello")\n', '<p>前</p>\n'.repeat(202) + '<hr>\r\n' + '<p>后</p>\n'.repeat(203)]
  const applied = ['# 修改版\nprint("hello")\n', '<p>修改版</p>\n']
  async function write(root: string, values: string[]) {
    for (const [i, name] of names.entries()) await writeFile(join(root, name), values[i])
  }
  async function check(values: string[]) {
    for (const [i, name] of names.entries()) assert.deepEqual(await readFile(join(project, name)), Buffer.from(values[i]), name)
  }
  await write(project, original)
  await run('add', '--', ...names)
  await run('commit', '-m', 'baseline')
  for (const [i, name] of names.entries()) {
    assert.equal(await run('cat-file', 'blob', 'HEAD:' + name), original[i].replaceAll('\r\n', '\n'))
  }
  const tree = () => run('rev-parse', 'HEAD^{tree}')
  const initialTree = await tree()
  await check(original)
  const runtime = {name: 'fixture', installed: true, version: 'test'}
  let selected: string
  const agents = nativeAgents({
    runtimes: {codex: runtime, antigravity: runtime},
    startRun() { throw Error('不应调用真实会话') },
    startWrite({cwd}) {
      const done = (async () => {
        if (cwd === selected) await write(cwd, applied)
        return {ok: true, cancelled: false}
      })()
      return {done, cancel() {}}
    },
  })
  async function open() {
    const store = new Store(join(dataDir, 'workspace.sqlite'))
    app = await createApp({store, defaultProjectPath: project, agents, dataDir, desktopRoot})
    app.addHook('onClose', async () => store.close())
  }
  await open()
  const post = (url: string, payload: object = {}) => app.inject({url, method: 'POST', payload})
  const projectId = (await app!.inject('/api/state')).json().projects[0].id
  const created = await post('/api/projects/' + projectId + '/tasks', {title: '混合换行', goal: '更新说明', acceptance: '保留原文格式'})
  assert.equal(created.statusCode, 201, created.body)
  const taskId = created.json<Task>().id
  const base = '/api/tasks/' + taskId
  const approved = await post(base + '/approve')
  assert.equal(approved.statusCode, 200, approved.body)
  selected = approved.json<Task>().workspaces.find(item => item.slot === 'B')!.path
  const started = await post(base + '/competition', {confirmWrite: true})
  assert.equal(started.statusCode, 202, started.body)
  const deadline = Date.now() + 30_000
  while (!(await app!.inject(base + '/competition')).json<{competition: Competition}>().competition.finishedAt) {
    assert.ok(Date.now() < deadline, '等待模拟助手超时')
    await delay(50)
  }
  const item = (await app!.inject(base + '/preview')).json<PreviewResponse>().items.find(i => i.slot === 'B')!
  assert.ok(item.snapshotHash)
  const target = {taskId, mode: 'competition', candidateId: item.candidateId, executionId: item.executionId, snapshotHash: item.snapshotHash}
  const url = base + '/result-merge'
  async function preview(operation: MergeOperation) {
    const response = await post(url + '/preview', {...target, operation})
    assert.equal(response.statusCode, 200, response.body)
    const plan = response.json<{preview: MergePreview}>().preview
    assert.deepEqual(plan.conflicts, [])
    assert.ok(plan.id)
    assert.deepEqual(plan.files.map(f => f.path).sort(), [...names].sort())
    return plan
  }
  const confirm = (p: MergePreview) => post(url + '/confirm', {...target, operation: p.operation, previewId: p.id,
    expectedHead: p.head, confirm: true})
  const plan = await preview('merge')
  await check(original)
  const merged = await confirm(plan)
  assert.equal(merged.statusCode, 200, merged.body)
  assert.equal(merged.json().receipt.status, 'merged')
  await check(applied)
  await app!.close()
  await open()
  assert.deepEqual((await app!.inject(url)).json(), merged.json())
  const undo = await preview('rollback')
  const edited = [applied[0], applied[1] + '<p>新编辑</p>\n']
  await writeFile(join(project, names[1]), edited[1])
  assert.equal((await confirm(undo)).statusCode, 409)
  await check(edited)
  assert.equal((await run('rev-parse', 'HEAD')).trim(), merged.json().receipt.mergeCommit)
  await writeFile(join(project, names[1]), applied[1])
  const restored = await confirm(await preview('rollback'))
  assert.equal(restored.statusCode, 200, restored.body)
  assert.equal(restored.json().receipt.status, 'rolled_back')
  await check(original)
  assert.equal(await tree(), initialTree)
  assert.equal(await run('status', '--porcelain', '--untracked-files=all'), '')
})
