import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { Competition } from '../server/competition-store.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import { checkVersion, type LocalReport } from '../shared/local-checks.ts'
import type { PreviewResponse } from '../shared/preview.ts'

const filename = 'preferences.json'
const original = '{"theme":"default"}\n'
const firstA = '{"theme":"valid_first_A"}\n'
const firstB = '{"theme":"invalid_first_B",}\n'
const fixedB = '{"theme":"fixed_B"}\n'
const stillBroken = '{"theme":"missing_brace_B"\n'
const runtime = {name: 'fixture', installed: true, version: 'test'}

for (const [title, secondB] of [
  ['只修出错的 B，重新检查当前文件并保留修复前版本', fixedB],
  ['没同意自动修复时只检查，两位助手各调用一次', undefined],
  ['B 修完还有问题时展示新失败结果，不再继续调用', stillBroken],
] as const) {
  test('两人各做一版 · ' + title, {timeout: 60_000}, async () => {
    await using temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-auto-result-'))
    const project = join(temp.path, 'repo'), dataDir = join(temp.path, 'data'), desktopRoot = join(temp.path, 'work')
    await mkdir(project)
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
    const git = async (...args: string[]) => (await promisify(execFile)('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
    ], {cwd: project, windowsHide: true, env: {...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0'}})).stdout.trim()
    await git('init', '-b', 'main')
    await git('config', 'core.autocrlf', 'false')
    const file = (cwd: string) => join(cwd, filename)
    await writeFile(file(project), original)
    await git('add', '--', filename)
    await git('commit', '-m', 'base')

    const calls = {A: [] as string[], B: [] as string[]}
    let task: Task
    const agents = nativeAgents({
      runtimes: {codex: runtime, antigravity: runtime},
      startRun() { throw Error('本机检查不需要调用点评助手') },
      startWrite({cwd, prompt}) {
        const slot = task.workspaces.find(w => w.path === cwd)?.slot
        assert.ok(slot, '只允许写入本测试分配的副本')
        const count = calls[slot].push(prompt)
        const done = (async () => {
          assert.ok(count <= (slot === 'B' && secondB ? 2 : 1), '不应额外调用助手')
          assert.equal(await readFile(file(cwd), 'utf8'), count === 1 ? original : firstB)
          await writeFile(file(cwd), slot === 'A' ? firstA : count === 1 ? firstB : secondB!)
          return {ok: true, cancelled: false}
        })()
        return {done, cancel() {}}
      },
    })

    const store = new Store(join(dataDir, 'workspace.sqlite'))
    const app = await createApp({store, agents, dataDir, desktopRoot, defaultProjectPath: project})
    try {
      const post = (url: string, payload: object = {}) => app.inject({method: 'POST', url, payload})
      const projectId = (await app.inject('/api/state')).json().projects[0].id
      const created = await post('/api/projects/' + projectId + '/tasks', {
        title: '修改主题', goal: '更新默认主题', acceptance: '配置文件能读取',
      })
      assert.equal(created.statusCode, 201, created.body)
      const base = '/api/tasks/' + created.json<Task>().id
      const approval = await post(base + '/approve')
      assert.equal(approval.statusCode, 200, approval.body)
      task = approval.json<Task>()
      const started = await post(base + '/competition', secondB ? {confirmWrite:true, confirmRepair:true} : {confirmWrite:true})
      assert.equal(started.statusCode, 202, started.body)
      const deadline = Date.now() + 40_000
      let record: Competition
      for (;;) {
        const state = await app.inject(base + '/competition')
        assert.equal(state.statusCode, 200, state.body)
        record = state.json<{competition: Competition}>().competition
        if (record.finishedAt) break
        assert.ok(Date.now() < deadline, '等待两位模拟助手和本机检查超时')
        await delay(80)
      }
      const a = record.candidates.find(c => c.slot === 'A')!
      const b = record.candidates.find(c => c.slot === 'B')!
      assert.equal(calls.A.length, 1)
      assert.equal(calls.B.length, secondB ? 2 : 1)
      assert.equal(a.executions.length, 1)
      assert.equal(b.executions.length, calls.B.length)
      assert.equal(await readFile(file(project), 'utf8'), original)
      assert.equal(await git('rev-parse', 'HEAD'), task.baseCommit)
      assert.equal(await readFile(file(a.path), 'utf8'), firstA)
      assert.equal(await readFile(file(b.path), 'utf8'), secondB ?? firstB)

      const response = await app.inject(base + '/preview')
      assert.equal(response.statusCode, 200, response.body)
      const {items, localReports, priorReports} = response.json<PreviewResponse & {
        localReports: LocalReport[]; priorReports?: LocalReport[]
      }>()
      assert.equal(localReports.length, 2)
      for (const candidate of [a, b]) {
        const item = items.find(row => row.slot === candidate.slot)!
        const report = localReports.find(row => row.slot === candidate.slot)!
        assert.equal(report.version, checkVersion)
        assert.equal(item.executionId, candidate.executions.at(-1)!.id)
        assert.ok(item.snapshotHash)
        assert.equal(report.snapshotHash, item.snapshotHash)
        const syntax = report.checks.find(c => c.id === 'syntax' && c.file === filename)
        assert.equal(syntax?.status, candidate === a || secondB === fixedB ? 'pass' : 'fail')
      }

      // 最终结果和修复前记录必须各自绑定正确的版本，首版 B 的问题不能被新结果覆盖。
      const old = store.competitions.originalSnapshot(task.id, b.id)
      if (secondB) {
        assert.ok(old)
        assert.equal(old.files.find(f => f.path === filename)?.content?.toString(), firstB)
        const first = priorReports?.find(r => r.slot === 'B')
        assert.equal(first?.snapshotHash, old.hash)
        assert.notEqual(first?.snapshotHash, localReports.find(r => r.slot === 'B')?.snapshotHash)
        const issue = first?.checks.find(c => c.id === 'syntax' && c.file === filename)
        assert.equal(issue?.status, 'fail')
        assert.ok(issue?.fix && calls.B[1].includes(issue.fix))
        assert.doesNotMatch(calls.B[1], /invalid_first_B|valid_first_A/)
        assert.equal(store.competitions.originalSnapshot(task.id, a.id), undefined)
      } else {
        assert.equal(old, undefined)
        assert.equal(priorReports?.length ?? 0, 0)
      }
    } finally {
      await app.close()
      store.close()
    }
  })
}
