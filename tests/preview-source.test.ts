import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtempDisposable, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { collectCompetitionDiff } from '../server/competition-diff.ts'
import type { Candidate, Competition } from '../server/competition-store.ts'
import { readPreviewCandidate, readPreviewSource } from '../server/preview-source.ts'
import type { Task } from '../server/task-store.ts'
import { ensureWorktree, inspectBase, workspacePlan } from '../server/worktrees.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const baseline = '<link href="./site/theme.css?v=1" rel="stylesheet"><h1>原页面</h1>'

async function fixture(t: TestContext) {
  const root = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'preview-source-'))
  t.after(() => root.remove())
  const project = path.join(root.path, 'project')
  const dataDir = path.join(root.path, 'data')
  const desktopRoot = path.join(dataDir, 'worktrees')
  const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=QA', '-c', 'user.email=test@localhost', ...args,
  ], { cwd, windowsHide: true })
  await mkdir(path.join(project, 'site'), { recursive: true })
  await git(project, 'init', '-b', 'main')
  await git(project, 'config', 'core.autocrlf', 'false')
  const baseFile = (name: string, value: string | Buffer) => writeFile(path.join(project, name), value)
  await Promise.all([
    baseFile('index.html', baseline), baseFile('preview.html', '无关的页面'), baseFile('.gitignore', 'ignored.css\n'),
    baseFile('site/theme.css', 'body { background: url("icon%201.png") }'), baseFile('site/icon 1.png', png),
    baseFile('site/other.css', '未引用的样式'), baseFile('site/old.css', '已删除的样式'),
    baseFile('site/private.css', '隐私内容'), baseFile('site/.hidden.css', '隐藏内容'), baseFile('outside.css', '上层目录'),
  ])
  await git(project, 'add', '--all')
  await git(project, 'commit', '-m', 'base')
  const baseCommit = await inspectBase(project)
  const id = randomUUID()
  const plan = workspacePlan(desktopRoot, id, 'A')
  await ensureWorktree(project, baseCommit, plan)
  const now = new Date().toISOString()
  const task: Task = {
    id, projectId: randomUUID(), title: '页面', goal: '标题', acceptance: '展示', baseCommit, status: 'ready',
    error: null, createdAt: now, approvedAt: now, workspaces: [{ slot: 'A', ...plan, sessionId: null }], handoffs: [],
  }
  const candidate: Candidate = {
    id: randomUUID(), slot: 'A', kind: 'implementation', ...plan,
    executions: [{ id: randomUUID(), slot: 'A', startedAt: now, finishedAt: now, status: 'succeeded',
      nativeSessionId: null, summary: '私有摘要', error: null, files: [], commands: [], usage: null, model: null, reasoningEffort: null }],
  }
  const execution = candidate.executions[0]
  const record: Competition = {
    id: randomUUID(), taskId: id, startedAt: now, finishedAt: now, model: null, reasoningEffort: null, status: 'succeeded',
    handoffRevision: null, candidates: [candidate], lanes: [{ ...execution, status: 'succeeded' }], target: { branch: 'main', head: baseCommit },
  }
  const local = (name: string) => path.join(plan.path, name)
  const write = (name: string, content: string | Buffer) => writeFile(local(name), content)
  const finish = async () => { execution.files = await collectCompetitionDiff(project, plan, baseCommit) }
  const args = [task, project, dataDir, desktopRoot, record, candidate.id] as const
  const read = () => readPreviewSource(...args)
  return { args, task, project, dataDir, desktopRoot, candidate, execution, record, local, write, finish, read, git }
}

test('静态预览采用当前候选的真实产物，只补充冻结基准中明确引用的本地样式与位图', { timeout: 60_000 }, async t => {
  const { project, record, candidate, execution, local, write, finish, read, git } = await fixture(t)
  const replacement = Buffer.concat([png, Buffer.from('1')])
  await write('site/icon 1.png', replacement)
  await finish()
  const imageOnly = await read()
  assert.equal(imageOnly.entry, 'index.html')
  assert.equal(imageOnly.images['site/icon 1.png'], 'data:image/png;base64,' + replacement.toString('base64'))
  await write('site/icon 1.png', png)
  const css = 'body { background: url("./icon%201.png#logo") } /* url(other.png) */'
  await write('site/theme.css', css)
  await finish()
  const original = await read()
  assert.equal(original.entry, 'index.html')
  assert.equal(original.html, baseline)
  assert.deepEqual(original.styles, { 'site/theme.css': css })
  assert.deepEqual(original.images, { 'site/icon 1.png': 'data:image/png;base64,' + png.toString('base64') })

  const html = `<h1>独立预览</h1><link REL=stylesheet href='theme.css'>
    <img src="demo.png"><img src="fake.png"><img src="https://example.invalid/other.png">
    <script>throw new Error('<link rel="stylesheet" href="other.css">')</script>
    <!-- <link rel=stylesheet href=other.css> -->
    <link rel=stylesheet href="../outside.css"><link rel=stylesheet href="%2e%2e/outside.css">
    <link rel=stylesheet href="/outside.css"><link rel=stylesheet href="//example.invalid/external.css">
    <link rel=stylesheet href=".hidden.css"><link rel=stylesheet href="private.css">
    <link rel=stylesheet href="ignored.css"><link rel=stylesheet href="old.css">`
  await write('index.html', '另一个页面')
  await write('site/preview.html', html)
  await write('site/ignored.css', '被忽略的样式')
  await write('site/demo.png', png)
  await write('site/fake.png', '伪装成图片的文本')
  await write('site/other.png', png)
  await rename(local('site/old.css'), local('site/renamed.css'))
  await finish()
  execution.status = 'failed'
  record.status = 'partial'
  candidate.executions.unshift({ ...execution, id: randomUUID(), files: [] })
  const page = await read()
  assert.equal(page.entry, 'site/preview.html')
  assert.equal(page.html, html)
  assert.equal(page.executionId, execution.id)
  assert.equal(page.candidateId, candidate.id)
  assert.deepEqual(page.styles, original.styles)
  assert.deepEqual(page.images, { ...original.images, 'site/demo.png': 'data:image/png;base64,' + png.toString('base64') })
  assert.doesNotMatch(JSON.stringify(page), /隐私内容|隐藏内容|私有摘要|伪装成图片|被忽略的样式|已删除的样式/)
  assert.equal((await git(project, 'status', '--porcelain')).stdout, '')
  assert.equal(await readFile(local('site/preview.html'), 'utf8'), html)
})

test('执行、任务、验收和工作树必须相符，同路径文件在验收后被替换也拒绝预览', { timeout: 60_000 }, async t => {
  const { args, task, project, dataDir, desktopRoot, candidate, execution, record, write, read, git } = await fixture(t)
  await assert.rejects(readPreviewSource(task, project, dataDir, desktopRoot, record, '../outside.html'), { statusCode: 404 })
  await assert.rejects(readPreviewSource({ ...task, id: randomUUID() }, project, dataDir, desktopRoot, record, candidate.id), { statusCode: 404 })
  candidate.executions.push({ ...execution, id: randomUUID(), finishedAt: null, status: 'running' })
  await assert.rejects(read(), /执行结束/)
  candidate.executions.pop()
  const expectedPath = candidate.path
  candidate.path = project
  await assert.rejects(read(), /工作区路径/)
  candidate.path = expectedPath
  await write('demo.html', '<h1>实际内容</h1>')
  await assert.rejects(read(), /清单与执行记录/)
  execution.files = [{ path: 'demo.html', status: 'added', patch: '旧补丁' }]
  const { source, snapshot } = await readPreviewCandidate(...args)
  assert.equal(source.snapshotHash, snapshot.hash)
  assert.equal(source.html, '<h1>实际内容</h1>')
  record.acceptance = {
    id: randomUUID(), suiteHash: 'suite', suite: { modulePath: 'entry.js', exportName: 'run', cases: [] },
    finishedAt: new Date().toISOString(), lanes: [{
      slot: candidate.slot, executionId: execution.id, candidateId: candidate.id, sourceHash: null, elapsedMs: 1, passed: 0, results: [],
      snapshot: { id: randomUUID(), hash: snapshot.hash, baseCommit: task.baseCommit,
        files: snapshot.files.map(({ content, ...file }) => ({ ...file, size: content?.length ?? 0 })) },
    }],
  }
  assert.deepEqual(await read(), source)
  const lanes = record.acceptance.lanes
  record.acceptance.lanes = []
  await assert.rejects(read(), /验收与当前方案/)
  record.acceptance.lanes = lanes
  record.acceptance.lanes[0].executionId = randomUUID()
  await assert.rejects(read(), /验收与当前方案/)
  record.acceptance.lanes[0].executionId = execution.id
  await write('demo.html', '<h1>替换内容</h1>')
  await assert.rejects(read(), /验收快照不一致/)
  await git(candidate.path, 'commit', '--allow-empty', '-m', 'unexpected')
  await assert.rejects(read(), /HEAD 已偏离/)
})

test('预览拒绝无关页面、无效文本、资源超限和链接', { timeout: 60_000 }, async t => {
  const { execution, read, write, local, project } = await fixture(t)
  await assert.rejects(read(), /未找到可预览/)
  execution.files = [{ path: 'demo.html', status: 'added', patch: '' }]
  await write('demo.html', Buffer.from([0xff, 0]))
  await assert.rejects(read(), /UTF-8/)
  await write('demo.html', 'a'.repeat(256 * 1024 + 1))
  await assert.rejects(read(), /256 KiB/)
  await write('demo.html', Array.from({ length: 25 }, (_, i) => '<img src="' + i + '.png">').join(''))
  await assert.rejects(read(), /24 张图片/)
  await write('demo.html', '<img src="1.png"><img src="2.png">')
  const large = Buffer.alloc(1024 * 1024)
  png.copy(large)
  for (const name of ['1.png', '2.png']) {
    await write(name, large)
    execution.files.push({ path: name, status: 'added', patch: '' })
  }
  await assert.rejects(read(), /合计超过 2 MiB/)
  await link(path.join(project, 'index.html'), local('leak.html'))
  await assert.rejects(read(), /硬链接/)
})
