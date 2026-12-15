import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { captureSnapshot, readTarget } from '../server/competition-diff.ts'
import { ensureWorktree, inspectBase, workspacePlan } from '../server/worktrees.ts'

test('候选快照包含完整字节和执行位，拒绝不完整数据；目标分支与基准可单独核对', { timeout: 60_000 }, async t => {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(path.join(parent, 'cs-'))
  t.after(async () => {
    if (path.dirname(root) !== parent || !path.basename(root).startsWith('cs-')) throw new Error('测试目录异常')
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const project = path.join(root, 'p')
  await mkdir(project)
  const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=QA', '-c', 'user.email=test@localhost', ...args,
  ], { cwd, windowsHide: true })
  await git(project, 'init', '-b', 'main')
  await git(project, 'config', 'core.filemode', 'false')
  await git(project, 'config', 'core.autocrlf', 'false')
  await writeFile(path.join(project, 'run'), 'base')
  await writeFile(path.join(project, 'old'), 'deleted')
  await git(project, 'add', '--', 'run', 'old')
  await git(project, 'update-index', '--chmod=+x', 'run')
  await git(project, 'commit', '-m', 'baseline')
  const base = await inspectBase(project)
  assert.deepEqual(await readTarget(project), { branch: 'main', head: base })
  await git(project, 'switch', '-c', 'feat/other')
  assert.deepEqual(await readTarget(project), { branch: 'feat/other', head: base })
  await git(project, 'switch', '--detach', base)
  await assert.rejects(readTarget(project), /分离/)
  await git(project, 'switch', 'main')
  const plan = workspacePlan(path.join(root, 'w'), randomUUID(), 'A')
  await ensureWorktree(project, base, plan)
  const file = (name: string) => path.join(plan.path, name)
  const snapshot = () => captureSnapshot(project, plan, base)
  await writeFile(file('run'), 'updated\r\n')
  await unlink(file('old'))
  const binary = Buffer.alloc(100_000, 0xff)
  binary[0] = 0
  await writeFile(file('二 进制.dat'), binary)
  const first = await snapshot()
  assert.equal(first.baseCommit, base)
  assert.deepEqual(first.files.map(f => [f.path, f.mode, f.status]), [
    ['old', '100644', 'deleted'], ['run', '100755', 'modified'], ['二 进制.dat', '100644', 'added'],
  ])
  assert.equal(first.files[0].content, null)
  assert.equal(first.files[0].hash, null)
  assert.deepEqual(first.files[1].content, Buffer.from('updated\r\n'))
  assert.deepEqual(first.files[2].content, binary)
  assert.equal(first.files[2].hash, createHash('sha256').update(binary).digest('hex'))
  assert.equal((await snapshot()).hash, first.hash)
  binary[binary.length - 1] = 1
  await writeFile(file('二 进制.dat'), binary)
  const changed = await snapshot()
  assert.notEqual(changed.hash, first.hash)
  await git(plan.path, 'update-index', '--chmod=-x', 'run')
  const mode = await snapshot()
  assert.equal(mode.files[1].mode, '100644')
  assert.notEqual(mode.hash, changed.hash)
  await rename(file('二 进制.dat'), file('alt.dat'))
  assert.notEqual((await snapshot()).hash, mode.hash)
  await link(path.join(project, 'run'), file('hard'))
  await assert.rejects(snapshot(), /硬链接/)
  await unlink(file('hard'))
  await writeFile(file('alt.dat'), Buffer.alloc(4 * 1024 * 1024 + 1))
  await assert.rejects(snapshot(), /4 MiB/)
  await git(plan.path, 'update-index', '--assume-unchanged', 'run')
  await assert.rejects(snapshot(), /跳过检查/)
  await git(plan.path, 'update-index', '--no-assume-unchanged', 'run')
  const large = Buffer.alloc(4 * 1024 * 1024)
  for (const name of ['alt.dat', 'b.dat', 'c.dat', 'd.dat']) await writeFile(file(name), large)
  await assert.rejects(snapshot(), /16 MiB/)
  await Promise.all(Array.from({ length: 96 }, (_, i) => writeFile(file('part-' + i), '')))
  await assert.rejects(snapshot(), /100 个变更/)
  await assert.rejects(captureSnapshot(project, { ...plan, branch: 'main' }, base), /不匹配/)
  await assert.rejects(captureSnapshot(project, plan, '0'.repeat(40)), /HEAD 已偏离/)
  assert.equal(await readFile(path.join(project, 'run'), 'utf8'), 'base')
  assert.equal((await git(project, 'status', '--porcelain')).stdout, '')
})
