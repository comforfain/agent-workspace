import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { assertCleanCompetitionWorktree, collectCompetitionDiff } from '../server/competition-diff.ts'
import { ensureWorktree, inspectBase, workspacePlan } from '../server/worktrees.ts'

const execute = promisify(execFile)

test('并行实现只比较冻结提交和当前工作区，限制大文件、二进制和链接读取', { timeout: 60_000 }, async t => {
  const temporary = await realpath(tmpdir())
  const temp = await mkdtemp(path.join(temporary, 'agent-competition-diff-'))
  t.after(async () => {
    if (path.dirname(temp) !== temporary || !path.basename(temp).startsWith('agent-competition-diff-')) throw new Error('测试目录异常')
    await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const project = path.join(temp, 'project')
  await mkdir(project)
  const git = (cwd: string, ...args: string[]) => execute('git', [
    '-c', 'user.name=Workspace Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', ...args
  ], { cwd, windowsHide: true })
  await git(project, 'init', '-b', 'main')
  await git(project, 'config', 'core.autocrlf', 'false')
  await writeFile(path.join(project, 'shared.txt'), 'one\nold\nthree\n')
  await writeFile(path.join(project, 'gone.txt'), 'remove me')
  await mkdir(path.join(project, 'nested'))
  await writeFile(path.join(project, 'nested', 'inside.txt'), 'tracked inside the workspace')
  await writeFile(path.join(project, '.gitattributes'), '*.txt diff=custom\n')
  await git(project, 'add', '.')
  await git(project, 'commit', '-m', 'base')
  const base = await inspectBase(project)
  const plan = workspacePlan(path.join(temp, 'trees'), randomUUID(), 'A')
  await ensureWorktree(project, base, plan)
  await assertCleanCompetitionWorktree(project, plan, base)
  assert.deepEqual(await collectCompetitionDiff(project, plan, base), [])
  await git(project, 'config', 'diff.custom.command', 'exit 92')
  await git(project, 'config', 'diff.custom.textconv', 'exit 93')
  await git(project, 'config', 'diff.external', 'exit 94')
  const dir = plan.path
  await writeFile(path.join(dir, 'shared.txt'), 'one\nnew\nthree\n')
  await unlink(path.join(dir, 'gone.txt'))
  await writeFile(path.join(dir, '--[untracked].txt'), '独立新文件')
  await writeFile(path.join(dir, 'large.txt'), Buffer.alloc(100_000, 120))
  await writeFile(path.join(dir, 'binary.dat'), Buffer.from([65, 0, 66]))
  await writeFile(path.join(dir, 'empty'), '')
  const outside = path.join(temp, 'outside.txt')
  await writeFile(outside, 'Only the external file may contain this string.')
  await link(outside, path.join(dir, 'hardlinked.txt'))
  await unlink(path.join(dir, 'nested', 'inside.txt'))
  await rmdir(path.join(dir, 'nested'))
  const outsideDirectory = path.join(temp, 'external')
  await mkdir(outsideDirectory)
  await writeFile(path.join(outsideDirectory, 'inside.txt'), 'external linked directory content')
  await symlink(outsideDirectory, path.join(dir, 'nested'), process.platform === 'win32' ? 'junction' : 'dir')
  const index = (await git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index')).stdout.trim()
  const hashIndex = async () => createHash('sha256').update(await readFile(index)).digest('hex')
  const originalIndex = await hashIndex()
  await assert.rejects(assertCleanCompetitionWorktree(project, plan, base), /已有改动/)
  const files = await collectCompetitionDiff(project, plan, base)
  assert.equal(await hashIndex(), originalIndex)
  assert.deepEqual(files.find(f => f.path === 'shared.txt'), {
    path: 'shared.txt', status: 'modified', patch: '--- a/shared.txt\n+++ b/shared.txt\n@@ -1,3 +1,3 @@\n one\n-old\n+new\n three'
  })
  assert.match(files.find(f => f.path === '--[untracked].txt')!.patch, /\+独立新文件/)
  assert.match(files.find(f => f.path === 'gone.txt')!.patch, /-remove me/)
  assert.equal(files.find(f => f.path === 'gone.txt')!.status, 'deleted')
  assert.equal(files.find(f => f.path === 'empty')!.status, 'added')
  assert.match(files.find(f => f.path === 'binary.dat')!.patch, /二进制/)
  assert.equal(files.find(f => f.path === 'large.txt')!.truncated, true)
  assert.match(files.find(f => f.path === 'hardlinked.txt')!.patch, /硬链接/)
  assert.ok(!JSON.stringify(files).includes('Only the external file'))
  assert.equal(files.find(f => f.path === 'nested/inside.txt')!.status, 'deleted')
  assert.ok(!JSON.stringify(files).includes('external linked directory content'))
  assert.equal(await readFile(path.join(project, 'shared.txt'), 'utf8'), 'one\nold\nthree\n')
  assert.ok((await lstat(path.join(project, 'gone.txt'))).isFile())
  await git(dir, 'add', '--', 'shared.txt')
  await git(dir, 'commit', '-m', 'unexpected commit')
  await assert.rejects(collectCompetitionDiff(project, plan, base), /HEAD 已偏离/)
  await assert.rejects(collectCompetitionDiff(project, { ...plan, branch: 'main' }, base), /不匹配/)
})
