import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { Competition } from '../server/competition-store.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import type { MergePreview } from '../shared/merge.ts'
import { pairActive, type PairRun } from '../shared/pair.ts'
import type { PreviewResponse } from '../shared/preview.ts'
import type { ProjectTrialTarget } from '../shared/project-trial.ts'

const runtime = {name: 'fixture', installed: true, version: 'test'}
const timeout = {timeout: 120_000}
async function setup(t: TestContext, mode: ProjectTrialTarget['mode']) {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-res-'))
  const project = join(temp.path, 'repo'), dataDir = join(temp.path, 'data'), desktopRoot = join(temp.path, 'work')
  await mkdir(project)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], {cwd: project, windowsHide: true, env: {...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0'}})).stdout.trim()
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  const note = (root = project) => join(root, 'note.txt')
  await writeFile(note(), 'base\n')
  await writeFile(join(project, 'obsolete.txt'), 'obsolete\n')
  await git('add', '--', 'note.txt', 'obsolete.txt')
  await git('commit', '-m', 'base')
  const tree = () => git('rev-parse', 'HEAD^{tree}')
  const head = () => git('rev-parse', 'HEAD')
  const baseTree = await tree()
  let selected: string
  const agents = nativeAgents({
    runtimes: {codex: runtime, antigravity: runtime},
    models: [{model: 'writer', efforts: ['low']}, {model: 'reviewer', efforts: ['low']}],
    startRun(input) {
      assert.equal(mode, 'pair')
      input.onEvent({kind: 'assistant', text: JSON.stringify({verdict: 'uncertain', summary: '请试用后决定。', findings: []})})
      return {done: Promise.resolve({ok: true, cancelled: false}), cancel() {}}
    },
    startWrite({cwd}) {
      const done = (async () => {
        if (selected === cwd) {
          await writeFile(note(cwd), 'updated\n')
          await writeFile(join(cwd, 'new.txt'), 'added\n')
          await unlink(join(cwd, 'obsolete.txt'))
        }
        return {ok: true, cancelled: false}
      })()
      return {done, cancel() {}}
    },
  })
  async function open() {
    const store = new Store(join(dataDir, 'workspace.sqlite'))
    const instance = await createApp({store, agents, dataDir, desktopRoot, defaultProjectPath: project})
    instance.addHook('onClose', async () => store.close())
    return instance
  }
  let app = await open()
  t.after(async () => { await app.close(); await temp.remove() })
  const post = (url: string, payload: object = {}) => app.inject({method: 'POST', url, payload})
  const projectId = (await app.inject('/api/state')).json().projects[0].id
  const created = await post('/api/projects/' + projectId + '/tasks', {title: '更改说明', goal: '修改说明', acceptance: '显示说明'})
  assert.equal(created.statusCode, 201, created.body)
  const base = '/api/tasks/' + created.json<Task>().id
  const approved = await post(base + '/approve')
  assert.equal(approved.statusCode, 200, approved.body)
  const task = approved.json<Task>()
  const choice = mode === 'pair' ? 'A' : 'B'
  selected = task.workspaces.find(w => w.slot === choice)!.path
  const binding = {agentId: 'codex', model: 'writer', reasoningEffort: 'low'}
  const started = await post(base + '/' + mode, mode === 'pair' ?
    {writer: binding, reviewer: {...binding, model: 'reviewer'}, confirmWrite: true, confirmReview: true, confirmRepair: true} : {confirmWrite: true})
  assert.equal(started.statusCode, 202, started.body)
  const url = base + '/result-merge'
  const status = async () => {
    const response = await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const current = async () => (await app.inject(base + '/competition')).json<{competition?: Competition; pair?: PairRun}>()
  const target = await (async (): Promise<ProjectTrialTarget> => {
    for (;;) {
      const {competition, pair} = await current()
      if (pair && !pairActive(pair.stage)) {
        assert.equal(pair.stage, 'attention', pair.error)
        return {mode, taskId: task.id, candidateId: pair.id, executionId: pair.id, snapshotHash: pair.rounds.at(-1)!.snapshotHash}
      }
      if (competition?.finishedAt) {
        assert.equal(competition.candidates.find(c => c.slot === 'A')?.executions.at(-1)?.files.length, 0)
        assert.equal(competition.acceptance, undefined)
        const items = (await app.inject(base + '/preview')).json<PreviewResponse>().items
        const item = items.find(row => row.slot === 'B')!
        assert.ok('error' in item && item.snapshotHash, '普通程序无需 HTML 也可以采用')
        return {mode, taskId: task.id, candidateId: item.candidateId, executionId: item.executionId, snapshotHash: item.snapshotHash}
      }
      await delay(50)
    }
  })()
  const preview = async (operation: 'merge' | 'rollback' = 'merge') => {
    const response = await post(url + '/preview', {...target, operation})
    assert.equal(response.statusCode, 200, response.body)
    const result = response.json<{preview: MergePreview}>().preview
    assert.equal(result.choice, choice)
    assert.equal(result.snapshotHash, target.snapshotHash)
    return result
  }
  const confirm = (p: MergePreview, extra: object = {}) => post(url + '/confirm', {...target, operation: p.operation,
    previewId: p.id, expectedHead: p.head, confirm: true, ...extra})
  return {base, url, task, post, status, target, note, selected, tree, head, baseTree, preview, confirm,
    currentItems: async () => (await app.inject(base + '/preview')).json<PreviewResponse>().items,
    restart: async () => {await app.close(); app = await open()}}
}

test('无验收且 A 空结果，B 可预览采用；重启和副本变化后按提交准确撤销', timeout, async t => {
  const s = await setup(t, 'competition')
  const {target, post, url} = s
  assert.deepEqual(await s.status(), {})
  const payload = {...target, operation: 'merge'}
  assert.equal((await post(url + '/preview', {...payload, path: 'x'})).statusCode, 400)
  assert.equal((await post(url + '/preview', {...payload, executionId: target.candidateId})).statusCode, 409)
  assert.equal((await post(url + '/preview', {...payload, snapshotHash: '0'.repeat(64)})).statusCode, 409)
  const first = await s.preview()
  assert.ok(first.id, JSON.stringify(first.conflicts))
  assert.equal((await s.confirm(first, {confirm: false})).statusCode, 400)
  await writeFile(s.note(s.selected), 'external\n')
  assert.equal((await s.confirm(first)).statusCode, 409)
  const refreshed = (await s.currentItems()).find(item => item.slot === 'B')!
  assert.notEqual(refreshed.snapshotHash, target.snapshotHash)
  assert.equal((await post(url + '/preview', {...payload, snapshotHash: refreshed.snapshotHash})).statusCode, 409,
    '刷新后仍须核对执行结束时记录的补丁')
  await writeFile(s.note(s.selected), 'updated\n')
  assert.equal((await s.confirm(first)).statusCode, 409, '失败的确认也消耗票据')
  assert.equal(await s.head(), s.task.baseCommit)
  const next = await s.preview()
  assert.deepEqual(next.files.map(f => f.status).sort(), ['added', 'deleted', 'modified'])
  const applied = await s.confirm(next)
  assert.equal(applied.statusCode, 200, applied.body)
  assert.deepEqual(applied.json().target, target)
  assert.equal(applied.json().receipt.mergeCommit, await s.head())
  assert.equal(await readFile(s.note(), 'utf8'), 'updated\n')
  await writeFile(s.note(s.selected), 'changed after apply\n')
  await s.restart()
  assert.deepEqual(await s.status(), applied.json())
  assert.equal((await post(url + '/preview', payload)).statusCode, 409)
  await writeFile(s.note(), 'user changes\n')
  const blocked = await s.preview('rollback')
  assert.equal(blocked.id, null)
  assert.ok(blocked.conflicts.length)
  assert.equal(await readFile(s.note(), 'utf8'), 'user changes\n')
  await writeFile(s.note(), 'updated\n')
  const undo = await s.preview('rollback')
  assert.ok(undo.id, JSON.stringify(undo.conflicts))
  const restored = await s.confirm(undo)
  assert.equal(restored.statusCode, 200, restored.body)
  assert.equal(restored.json().receipt.status, 'rolled_back')
  assert.deepEqual(await s.status(), restored.json())
  assert.equal(await s.tree(), s.baseTree)
  assert.equal(await readFile(s.note(), 'utf8'), 'base\n')
  assert.equal((await s.confirm(undo)).statusCode, 409)
})

test('双人协作需人工判断的最终轮可采用，预览后原项目被修改时拒绝写入', timeout, async t => {
  const s = await setup(t, 'pair')
  const first = await s.preview()
  assert.ok(first.id, JSON.stringify(first.conflicts))
  await writeFile(s.note(), 'user edit\n')
  assert.equal((await s.confirm(first)).statusCode, 409)
  assert.equal(await readFile(s.note(), 'utf8'), 'user edit\n')
  assert.equal(await s.head(), s.task.baseCommit)
  await writeFile(s.note(), 'base\n')
  const applied = await s.confirm(await s.preview())
  assert.equal(applied.statusCode, 200, applied.body)
  assert.equal(applied.json().receipt.status, 'merged')
  assert.equal(applied.json().choice, 'A')
  await s.restart()
  assert.deepEqual(await s.status(), applied.json())
})
