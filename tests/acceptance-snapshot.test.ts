import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { assertAcceptancePath, readAcceptanceSource } from '../server/competition-diff.ts'
import { ensureWorktree, inspectBase, workspacePlan } from '../server/worktrees.ts'

test('验收模块只接受工作区内可移植的 JS 路径，在读取仓库前拒绝非法路径', async () => {
  for (const name of [
    '', '.js', '.test.js', 'src/.git/config.js', '.private/index.mjs', './a.js', '../outside.js', 'src/../a.js',
    'src//a.js', 'src/a.js/', '/a.js', 'C:/a.js', 'C:a.js', 'src\\a.js', 'a.js:stream.js', 'src/aux.js',
    'com¹/index.js', 'src./a.js', 'src /a.js', 'a\0.js', 'a\n.js', 'a\ud800.js', 'a.ts', 'a.cjs', 'a.js.txt',
    'x'.repeat(510) + '.js',
  ]) {
    await assert.rejects(readAcceptanceSource('', { path: '', branch: '' }, '', name), { statusCode: 400 }, name)
  }
  assertAcceptancePath('单元 测试/src/foo.test.mjs')
  assertAcceptancePath('entry.js')
})

test('验收快照保留源文件字节，拒绝超限、非文本、链接及任务基准漂移', { timeout: 60_000 }, async t => {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(path.join(parent, 'agent-acceptance-snapshot-'))
  t.after(async () => {
    if (path.dirname(temp) !== parent || !path.basename(temp).startsWith('agent-acceptance-snapshot-')) throw new Error('测试目录异常')
    await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const project = path.join(temp, 'project')
  await mkdir(project)
  const execute = promisify(execFile)
  const git = (cwd: string, ...args: string[]) => execute('git', [
    '-c', 'user.name=Workspace Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', ...args
  ], { cwd, windowsHide: true })
  await git(project, 'init', '-b', 'main')
  await git(project, 'commit', '--allow-empty', '-m', 'base')
  const base = await inspectBase(project)
  const plan = workspacePlan(path.join(temp, 'trees'), randomUUID(), 'A')
  await ensureWorktree(project, base, plan)
  const read = (name: string) => readAcceptanceSource(project, plan, base, name)
  const entry = 'src/入口.mjs'
  const absolute = path.join(plan.path, entry)
  await mkdir(path.dirname(absolute))
  await assert.rejects(read(entry), /不存在/)
  const code = '\ufeffexport const answer = "你好"\r\n'
  const exactLimit = code + ' '.repeat(64 * 1024 - Buffer.byteLength(code))
  await writeFile(absolute, exactLimit)
  assert.equal(await read(entry), exactLimit)
  await writeFile(absolute, exactLimit + ' ')
  await assert.rejects(read(entry), /64 KiB/)
  for (const bytes of [[0x61, 0xc3, 0x28], [0x61, 0, 0x62]]) {
    await writeFile(absolute, Buffer.from(bytes))
    await assert.rejects(read(entry), /UTF-8/)
  }
  await writeFile(absolute, code)
  const outside = path.join(project, 'external.js')
  await writeFile(outside, 'export default "private"')
  await link(outside, path.join(plan.path, 'hard.js'))
  await symlink(project, path.join(plan.path, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(read('hard.js'), /链接/)
  await assert.rejects(read('linked/external.js'), /链接/)
  if (process.platform !== 'win32') {
    await symlink(outside, path.join(plan.path, 'link.js'))
    await assert.rejects(read('link.js'), /链接/)
  }
  await git(plan.path, 'commit', '--allow-empty', '-m', 'unexpected commit')
  await assert.rejects(read(entry), /HEAD 已偏离/)
  await git(plan.path, 'switch', '-c', 'another-branch', base)
  await assert.rejects(read(entry), /分支已改变/)
})
