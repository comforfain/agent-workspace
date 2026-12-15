import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  checkedWorkspace, desktopPlan, ensureWorktree, inspectBase, inspectWorktree, preparationPlan, workspacePlan,
} from '../server/worktrees.ts'

const run = promisify(execFile)

test('真实 Git 工作树按固定提交隔离、检查和恢复', { timeout: 60_000 }, async t => {
  const tempRoot = await realpath(tmpdir())
  const temp = await mkdtemp(path.join(tempRoot, 'agent-workspace-worktrees-'))
  t.after(async () => {
    if (path.dirname(temp) !== tempRoot || !path.basename(temp).startsWith('agent-workspace-worktrees-')) throw new Error('测试清理路径异常')
    await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const project = path.join(temp, '项目 with spaces')
  await mkdir(project)
  const git = (...args: string[]) => run('git', [
    '-c', 'user.name=Workspace Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: project, windowsHide: true })
  await assert.rejects(inspectBase(project), /选择至少已有一次提交的 Git 仓库根目录/)
  await git('init', '-b', 'main')
  await assert.rejects(inspectBase(project), /提交/)
  await writeFile(path.join(project, '共同文件.txt'), 'base')
  await git('add', '--', '共同文件.txt')
  await git('commit', '-m', 'baseline')
  const base = await inspectBase(project)
  const taskId = randomUUID()
  const worktrees = path.join(temp, 'worktrees')
  const a = workspacePlan(worktrees, taskId, 'A')
  const b = workspacePlan(worktrees, taskId, 'B')
  assert.throws(() => workspacePlan(worktrees, '../foo', 'A'), /无效/)
  await assert.rejects(ensureWorktree(project, base, workspacePlan(project, randomUUID(), 'A')), /重叠/)
  const hooks = path.join(temp, 'custom-hooks')
  await mkdir(hooks)
  await writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 42\n', { mode: 0o755 })
  await git('config', '--local', 'core.hooksPath', hooks)
  await git('config', '--local', 'filter.unused-driver.smudge', 'exit 42')
  await Promise.all([ensureWorktree(project, base, a), ensureWorktree(project, base, b)])
  await ensureWorktree(project, base, b)
  assert.deepEqual(await inspectWorktree(project, a), { head: base, changedFiles: [] })
  assert.deepEqual(await inspectWorktree(project, b), { head: base, changedFiles: [] })

  // 模拟旧版只创建了 A 就中断，重试须复用已登记的 A，缺失的 B 使用桌面工作区。
  const desktop = path.join(temp, 'd')
  const pendingId = randomUUID()
  const legacyA = workspacePlan(worktrees, pendingId, 'A')
  await ensureWorktree(project, base, legacyA)
  const repository = path.basename(project)
  const desktopB = desktopPlan(desktop, pendingId, project, 'B')
  for (const slot of ['A', 'B', 'C'] as const) {
    const name = 'agent-workspace-' + pendingId + (slot === 'C' ? '' : '-' + slot)
    assert.deepEqual(desktopPlan(desktop, pendingId, project, slot), {
      path: path.join(desktop, name, repository), branch: 'agent-workspace/' + pendingId + '/' + slot,
    })
  }
  assert.deepEqual(await preparationPlan(temp, desktop, project, pendingId, 'A'), legacyA)
  assert.deepEqual(await preparationPlan(temp, desktop, project, pendingId, 'B'), desktopB)
  await ensureWorktree(project, base, desktopB)
  assert.deepEqual(await inspectWorktree(project, desktopB), { head: base, changedFiles: [] })
  assert.deepEqual(await preparationPlan(temp, desktop, project, pendingId, 'B'), desktopB)
  assert.deepEqual(checkedWorkspace(temp, desktop, project, pendingId, { ...legacyA, slot: 'A' }), legacyA)
  assert.deepEqual(checkedWorkspace(temp, desktop, project, pendingId, { ...desktopB, slot: 'B' }), desktopB)

  const wrongRoot = path.join(temp, 'other')
  for (const forged of [
    desktopPlan(wrongRoot, pendingId, project, 'B'),
    workspacePlan(wrongRoot, pendingId, 'B'),
    { ...desktopB, branch: legacyA.branch },
    { ...desktopB, path: path.join(path.dirname(desktopB.path), 'different-repo') },
    legacyA,
  ]) {
    assert.throws(() => checkedWorkspace(temp, desktop, project, pendingId, { ...forged, slot: 'B' }), { statusCode: 409 })
  }
  const fakeId = randomUUID()
  await mkdir(workspacePlan(worktrees, fakeId, 'A').path, { recursive: true })
  await assert.rejects(preparationPlan(temp, desktop, project, fakeId, 'A'), { statusCode: 409 })

  await Promise.all([writeFile(path.join(a.path, '共同文件.txt'), 'A'), writeFile(path.join(b.path, '共同文件.txt'), 'B')])
  assert.equal(await readFile(path.join(project, '共同文件.txt'), 'utf8'), 'base')
  assert.equal(await readFile(path.join(a.path, '共同文件.txt'), 'utf8'), 'A')
  assert.equal(await readFile(path.join(b.path, '共同文件.txt'), 'utf8'), 'B')
  assert.deepEqual((await inspectWorktree(project, b)).changedFiles, ['共同文件.txt'])
  await assert.rejects(ensureWorktree(project, base, a), /包含修改/)
  await assert.rejects(inspectWorktree(project, { path: a.path, branch: b.branch }), /不匹配/)
  const subdir = path.join(project, 'subdir')
  await mkdir(subdir)
  await assert.rejects(inspectBase(subdir), /根目录/)
  await writeFile(path.join(project, '未提交.txt'), 'preserve')
  await assert.rejects(ensureWorktree(project, base, a), /未提交/)
  await git('add', '--', '未提交.txt')
  await git('commit', '-m', 'next')
  await assert.rejects(ensureWorktree(project, base, b), /偏离/)
  const actual = await inspectBase(project)
  assert.notEqual(actual, base)
  const foreign = path.join(temp, 'foreign')
  await mkdir(foreign)
  await git('-C', foreign, 'init', '-b', 'main')
  await assert.rejects(inspectWorktree(foreign, b), /仓库或分支已改变/)
  await assert.rejects(preparationPlan(temp, desktop, foreign, pendingId, 'A'), { statusCode: 409 })
  const external = path.join(temp, 'external')
  const redirected = path.join(temp, 'redirected')
  await mkdir(external)
  await symlink(external, redirected, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(ensureWorktree(project, actual, workspacePlan(redirected, randomUUID(), 'A')), /重定向/)
  await rename(a.path, a.path + '-moved')
  await assert.rejects(inspectWorktree(project, a), /移动/)
  await assert.rejects(ensureWorktree(project, actual, a), /Git 执行失败/)
  await writeFile(path.join(project, '.gitattributes'), '*.txt filter=optional-driver\n')
  await git('add', '--', '.gitattributes')
  await git('commit', '-m', 'declare optional conversion')
  const filteredBase = await inspectBase(project)
  const filteredPlan = workspacePlan(worktrees, randomUUID(), 'A')
  for (const command of ['clean', 'smudge', 'process']) {
    const key = 'filter.optional-driver.' + command
    await git('config', '--local', key, 'exit 42')
    await assert.rejects(ensureWorktree(project, filteredBase, filteredPlan), /文件 .*\.txt 使用外部 Git 过滤器 optional-driver/)
    await git('config', '--local', key, '')
  }
  assert.equal((await git('branch', '--list', filteredPlan.branch)).stdout, '')
  assert.equal(await readFile(path.join(project, '共同文件.txt'), 'utf8'), 'base')
  assert.equal(await inspectBase(project), filteredBase)
})
