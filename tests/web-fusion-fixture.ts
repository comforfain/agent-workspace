import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { LayoutMeasure } from '../server/layout-analysis.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexRun, startCodexWriteRun } from '../server/native.ts'
import { Store } from '../server/store.ts'
import { desktopPlan, ensureWorktree } from '../server/worktrees.ts'
import { previewVersion, type PreviewResponse } from '../shared/preview.ts'

export const code = { choice: 'B', reason: '交互反馈明确', caution: '需核对小屏' }
export const visual = { choice: 'A', reason: '首屏入口更醒目', caution: '字体稍小' }
export const slots = ['A', 'B', 'C']
export const imageBytes = (slot: string) => Buffer.from('private-image-' + slot)
export const combined = {
  choice: 'C', reason: '文字醒目，按钮反馈清楚', caution: '仍需核对连续点击的表现',
  comparison: slots.map(slot => ({slot, visual: slot + ' 首屏清晰', code: slot + ' 使用本地状态'})),
}
export const component = (slot: string) => 'import "./page.css";import {useState} from "react";' +
  'export default function Preview(){const [n,setN]=useState(0);' +
  'return <button onClick={()=>setN(n+1)}>阅读计划 ' + slot + ' {n}</button>}'
export const style = (slot: string) => 'button { color: ' + (slot === 'A' ? 'red' : 'green') + ' }'

export async function fixture(t: TestContext, measureLayout?: LayoutMeasure) {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-webc-'))
  const project = join(temp.path, 'repo')
  const dataDir = join(temp.path, 'data')
  const desktopRoot = join(temp.path, 'desktop')
  const dbPath = join(dataDir, 'workspace.sqlite')
  const store = new Store(dbPath)
  let app: Awaited<ReturnType<typeof createApp>>
  t.after(async () => {
    await app?.close()
    store.close()
    await temp.remove()
  })
  await mkdir(project)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], { cwd: project, windowsHide: true, env: { ...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } })).stdout.trim()
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(join(project, 'base.md'), 'private-unmodified-document')
  await git('add', '--', 'base.md')
  await git('commit', '-m', 'base')
  const head = await git('rev-parse', 'HEAD')
  const projectId = store.addProject(project).id
  const id = store.tasks.create(projectId, 'hidden-title', '做一个阅读计划页面', '点击按钮计数', head, 'main').id
  store.tasks.claim(id)
  const workspaces = (['A', 'B'] as const).map(slot => ({ slot, ...desktopPlan(desktopRoot, id, project, slot) }))
  for (const workspace of workspaces) {
    await ensureWorktree(project, head, workspace)
    await writeFile(join(workspace.path, 'Preview.tsx'), component(workspace.slot))
    await writeFile(join(workspace.path, 'page.css'), style(workspace.slot))
  }
  store.tasks.finish(id, workspaces)
  store.tasks.saveHandoff(id, 'A', 'private-handoff', 0, dataDir)
  const round = store.competitions.create(id)
  for (const candidate of round.candidates) {
    assert.ok(store.competitions.saveExecution(round.id, { ...candidate.executions[0],
      status: 'succeeded', finishedAt: new Date().toISOString(), summary: 'history-summary',
      nativeSessionId: 'secret-session-id', commands: [{ command: 'old-command', exitCode: 0 }],
      files: ['Preview.tsx', 'page.css'].map(path => ({path, status: 'added' as const, patch: 'old-patch'})),
    }))
  }
  store.competitions.finish(round)
  const current = () => store.competitions.get(id)!
  const original = current()
  const runtime = { name: 'fixture', installed: true, version: 'test' }
  const pending = () => Promise.withResolvers<{ok: boolean; cancelled: boolean}>()
  const completion = pending()
  const writes: (Parameters<typeof startCodexWriteRun>[0] & {completion: typeof completion})[] = []
  const reads: string[] = []
  const recommendations: Parameters<typeof startCodexRun>[0][] = []
  const agents = nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime }, codexModel: {model: 'fixture-model', reasoningEffort: 'low'},
    models: [{model: 'fixture-c', efforts: ['medium']}],
    startWrite(input) {
      // 每轮优化单独结束，避免复用上一次已经完成的 Promise。
      const run = writes.length ? pending() : completion
      writes.push({...input, completion: run})
      return {done: run.promise, cancel() { run.resolve({ok: false, cancelled: true}) }}
    },
    startRun(input) {
      const trio = input.images?.length === 3
      if (trio) recommendations.push(input)
      reads.push(trio ? 'recommendation' : input.images ? 'visual' : 'code')
      input.onEvent({kind: 'assistant', text: JSON.stringify(trio ? combined : input.images ? visual : code)})
      return {done: Promise.resolve({ok: true, cancelled: false}), cancel() {}}
    },
  })
  app = await createApp({store, defaultProjectPath: project, agents, dataDir, desktopRoot, measureLayout,
    async visualCapture(sources) {
      return sources.map(source => {
        assert.match(source.html, new RegExp('阅读计划 ' + source.slot + ' 0'))
        assert.equal(source.styles['component.css'], style(source.slot))
        return imageBytes(source.slot)
      })
    },
  })
  const base = '/api/tasks/' + id
  const post = (payload: Record<string, unknown>, suffix = '/preview/fusion') =>
    app.inject({method: 'POST', url: base + suffix, payload})
  const preview = async () => {
    const response = await app.inject(base + '/preview')
    assert.equal(response.statusCode, 200, response.body)
    return response.json<PreviewResponse>()
  }
  const expectedVersion = previewVersion((await preview()).items)
  assert.ok(expectedVersion)
  const identity = {competitionId: round.id, expectedVersion}
  const input = {...identity, confirmWrite: true, confirmCheck: true}
  const finish = async () => {
    const deadline = Date.now() + 35_000
    while (!current().fusion?.finishedAt) {
      assert.ok(Date.now() < deadline, '等待网页融合结束超时')
      await delay(50)
    }
    return current()
  }
  const plan = desktopPlan(desktopRoot, id, project, 'C')
  return {app, base, post, preview, identity, input, current, original, plan, workspaces, writes, reads, completion,
    finish, git, head, dbPath, id, recommendations}
}
