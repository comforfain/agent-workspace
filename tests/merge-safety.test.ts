import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { snapshotHash, type CandidateSnapshot } from '../server/competition-diff.ts'
import { prepareChanges, verifyAppliedTree, verifyCheckout, verifyDisk } from '../server/merge-plan.ts'
import { advanceBranch, checkedReceipt, makeCommit, mergeReceipt, verifyMergeCommit } from '../server/merge-git.ts'

type File = CandidateSnapshot['files'][number]
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function change(name: string, status: File['status'], value: string | Buffer | null, mode: File['mode'] = '100644'): File {
  const content = value === null ? null : Buffer.from(value)
  return { path: name, status, content, mode, hash: content && sha(content) }
}

async function repository(t: TestContext) {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(path.join(temp, 'ms-'))
  t.after(async () => {
    if (path.dirname(root) !== temp || !path.basename(root).startsWith('ms-')) throw new Error('测试目录异常')
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const project = path.join(root, 'p')
  await mkdir(project)
  const file = (name: string) => path.join(project, name)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args,
  ], { cwd: project, windowsHide: true, env: { ...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } })).stdout.trimEnd()
  await git('init', '-b', 'main')
  await git('config', 'core.filemode', 'false')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(file('.gitignore'), 'local.dat\nlinked\nnested\n')
  await writeFile(file('.gitattributes'), 'convert.txt ident\n')
  await writeFile(file('file.txt'), 'original\n')
  await writeFile(file('user.txt'), 'private\n')
  await writeFile(file('asset.bin'), Buffer.from([0, 255, 1]))
  await writeFile(file('old.txt'), 'remove me\n')
  await writeFile(file('script.sh'), 'echo demo\n')
  await git('add', '--all')
  await git('commit', '-m', 'baseline')
  const baseCommit = await git('rev-parse', 'HEAD')
  const identity = { taskId: randomUUID(), reviewId: randomUUID(), runId: randomUUID(), choice: 'A', branch: 'main', baseCommit }
  const preview = (files: File[], operation: 'merge' | 'rollback' = 'merge', head = baseCommit) => {
    const hash = snapshotHash(baseCommit, files)
    return prepareChanges(project, { ...identity, snapshotHash: hash }, { baseCommit, hash, files }, operation, head)
  }
  function proposal(files: File[]) {
    const hash = snapshotHash(baseCommit, files)
    return { snapshot: { baseCommit, files, hash }, identity: { ...identity, snapshotHash: hash } }
  }
  return { root, file, git, baseCommit, preview, proposal, project }
}

test('合并预检发现忽略项、父目录联接、硬链接、嵌套仓库和受保护配置，保留目标与外部文件', { timeout: 60_000 }, async t => {
  const { root, file, git, baseCommit, preview } = await repository(t)
  await writeFile(file('local.dat'), 'only local')
  const external = path.join(root, 'outside')
  await mkdir(external)
  await link(file('file.txt'), path.join(external, 'same.txt'))
  await symlink(external, file('linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await mkdir(file('nested/.git'), { recursive: true })
  assert.equal(await git('status', '--porcelain'), '')
  const protectedNames = ['.CoDeX/config.toml', 'docs/AGENTS.md', '.gitmodules', 'src/.gitattributes']
  const paths = ['local.dat', 'linked/new.txt', 'nested/new.txt', 'convert.txt', ...protectedNames]
  const {preview: plan} = await preview([
    ...paths.map(name => change(name, 'added', 'new')),
    change('file.txt', 'modified', 'changed'),
  ])
  const conflicts = plan.conflicts.join('\n')
  assert.match(conflicts, /local\.dat.*忽略/)
  assert.match(conflicts, /linked\/new\.txt.*链接/)
  assert.match(conflicts, /file\.txt.*链接/)
  assert.match(conflicts, /nested\/new\.txt.*嵌套/)
  assert.match(conflicts, /convert\.txt.*ident/)
  for (const name of protectedNames) assert.ok(plan.conflicts.some(reason => reason.includes(name) && reason.includes('禁止')), name)
  assert.equal(await readFile(file('local.dat'), 'utf8'), 'only local')
  assert.equal(await readFile(path.join(external, 'same.txt'), 'utf8'), 'original\n')
  await assert.rejects(readFile(path.join(external, 'new.txt')), { code: 'ENOENT' })
  assert.equal(await git('rev-parse', 'HEAD'), baseCommit)
})

test('合并预检拒绝无关的暂存修改、隐藏索引和 Git 操作标记，不刷新用户索引', { timeout: 60_000 }, async t => {
  const { file, git, preview } = await repository(t)
  const changes = [change('file.txt', 'modified', 'updated\n')]
  const plan = async () => (await preview(changes)).preview.conflicts.join('\n')
  assert.equal(await plan(), '')
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    await git('update-index', '--' + flag, '--', 'user.txt')
    await writeFile(file('user.txt'), 'hidden edit\n')
    assert.equal(await git('status', '--porcelain'), '')
    assert.match(await plan(), /隐藏修改.*user\.txt/)
    assert.equal(await readFile(file('user.txt'), 'utf8'), 'hidden edit\n')
    await writeFile(file('user.txt'), 'private\n')
    await git('update-index', '--no-' + flag, '--', 'user.txt')
  }
  await writeFile(file('user.txt'), 'staged work\n')
  await git('add', '--', 'user.txt')
  const indexBefore = await readFile(file('.git/index'))
  assert.match(await plan(), /未提交修改.*user\.txt/)
  await writeFile(file('.git/index.lock'), 'lock owned by test')
  await mkdir(file('.git/rebase-merge'))
  const conflicts = await plan()
  assert.match(conflicts, /index\.lock/)
  assert.match(conflicts, /rebase-merge/)
  assert.deepEqual(await readFile(file('.git/index')), indexBefore)
  assert.equal(await readFile(file('.git/index.lock'), 'utf8'), 'lock owned by test')
  assert.equal(await git('show', ':user.txt'), 'staged work')
})

test('合并与回退预览互逆，二进制保留摘要，超限预览不截断文件大小和字节摘要', { timeout: 60_000 }, async t => {
  const { file, git, baseCommit, preview } = await repository(t)
  const next = Buffer.from([0, 253, 1])
  const large = Buffer.alloc(128 * 1024 + 1, 65)
  const changes = [
    change('asset.bin', 'modified', next), change('empty.txt', 'added', ''),
    change('file.txt', 'modified', 'updated\n'), change('large.txt', 'added', large),
    change('old.txt', 'deleted', null), change('script.sh', 'modified', 'echo demo\n', '100755'),
  ]
  const forward = await preview(changes)
  assert.deepEqual(forward.preview.conflicts, [])
  assert.equal(forward.fingerprint, (await preview(changes)).fingerprint)
  const [binary, empty, text, truncated, deleted, script] = forward.preview.files
  assert.ok(binary.binary)
  assert.equal(binary.before?.sha256, sha(Buffer.from([0, 255, 1])))
  assert.equal(binary.after?.sha256, sha(next))
  assert.equal(empty.after?.size, 0)
  assert.equal(deleted.after, null)
  assert.match(text.patch, /-original\n\+updated/)
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.after?.size, large.length)
  assert.equal(truncated.after?.sha256, sha(large))
  assert.equal(script.before?.mode, '100644')
  assert.equal(script.after?.mode, '100755')
  assert.equal(await git('rev-parse', 'HEAD'), baseCommit)
  assert.equal(await git('status', '--porcelain'), '')

  // 只在临时仓库构造另一端的文件树，不调用工作台的提交或引用更新流程。
  for (const item of changes) {
    if (item.content === null) await unlink(file(item.path))
    else await writeFile(file(item.path), item.content)
  }
  await git('add', '--all')
  await git('update-index', '--chmod=+x', '--', 'script.sh')
  await git('commit', '-m', 'fixture candidate tree')
  const head = await git('rev-parse', 'HEAD')
  const reverse = await preview(changes, 'rollback', head)
  assert.deepEqual(reverse.preview.conflicts, [])
  assert.notEqual(reverse.fingerprint, forward.fingerprint)
  assert.equal(reverse.preview.files[0].binary, true)
  assert.match(reverse.preview.files[2].patch, /-updated\n\+original/)
  for (const [i, original] of forward.preview.files.entries()) {
    const inverse = reverse.preview.files[i]
    assert.deepEqual(inverse.before, original.after)
    assert.deepEqual(inverse.after, original.before)
    assert.equal(inverse.status, ({ added: 'deleted', deleted: 'added', modified: 'modified' } as const)[original.status])
  }
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
})

test('Windows 换行还原、二进制字节与可执行位都随反向提交精确恢复', { timeout: 60_000 }, async t => {
  const { project, file, git, baseCommit, proposal } = await repository(t)
  await git('config', 'core.autocrlf', 'true')
  // 模拟 Windows 克隆后的干净检出，索引 stat 信息也要对应 CRLF 工作副本。
  await writeFile(file('file.txt'), 'original\r\n')
  await writeFile(file('script.sh'), 'echo demo\r\n')
  await git('add', '--', 'file.txt', 'script.sh')
  assert.equal(await git('write-tree'), await git('rev-parse', baseCommit + '^{tree}'))
  assert.equal(await readFile(file('file.txt'), 'utf8'), 'original\r\n')
  assert.equal(await git('status', '--porcelain'), '')
  const { identity, snapshot } = proposal([
    change('file.txt', 'modified', 'replacement\n'),
    change('asset.bin', 'modified', Buffer.from([0, 255, 2, 0])),
    change('script.sh', 'modified', 'echo changed\n', '100755'),
  ])
  const merge = await prepareChanges(project, identity, snapshot, 'merge', baseCommit)
  assert.deepEqual(merge.preview.conflicts, [])
  assert.ok(merge.crlfHash)
  assert.equal(merge.preview.files[0].before?.checkout?.sha256, sha(Buffer.from('original\r\n')))
  const added = await makeCommit(project, identity, baseCommit, 'merge', snapshot, merge.crlfHash)
  await verifyAppliedTree(project, added, merge.preview.files)
  const validate = async () => { assert.equal(await git('rev-parse', 'HEAD'), baseCommit) }
  await advanceBranch(project, identity, 'merge', baseCommit, added, {
    finalCheck: validate, beforeWrite: () => verifyDisk(project, merge.preview.files, 'before'),
    afterWrite: () => verifyCheckout(project, added, merge.preview.files),
  })
  assert.equal(await readFile(file('file.txt'), 'utf8'), 'replacement\n')
  assert.match(await git('ls-tree', 'HEAD', 'script.sh'), /^100755 /)
  assert.deepEqual(await readFile(file('asset.bin')), Buffer.from([0, 255, 2, 0]))
  const restore = await verifyMergeCommit(project, identity, added, snapshot)
  assert.equal(restore, merge.crlfHash)
  assert.equal((await checkedReceipt(project, identity))?.status, 'merged')
  assert.equal((await checkedReceipt(project, { ...identity, choice: 'B' }))?.status, 'interrupted')
  const reverse = await prepareChanges(project, identity, snapshot, 'rollback', added, restore)
  assert.deepEqual(reverse.preview.conflicts, [])
  const undone = await makeCommit(project, identity, added, 'rollback', snapshot, restore)
  await advanceBranch(project, identity, 'rollback', added, undone, {
    finalCheck: () => verifyAppliedTree(project, added, reverse.preview.files, 'before'),
    beforeWrite: () => verifyDisk(project, reverse.preview.files, 'before'),
    afterWrite: () => verifyCheckout(project, undone, reverse.preview.files), restoreCRLF: !!restore,
  })
  assert.equal(await readFile(file('file.txt'), 'utf8'), 'original\r\n')
  assert.equal(await readFile(file('script.sh'), 'utf8'), 'echo demo\r\n')
  assert.match(await git('ls-tree', 'HEAD', 'script.sh'), /^100644 /)
  assert.deepEqual(await readFile(file('asset.bin')), Buffer.from([0, 255, 1]))
  assert.equal((await checkedReceipt(project, identity))?.status, 'rolled_back')
  assert.equal(await git('rev-parse', 'HEAD^{tree}'), await git('rev-parse', baseCommit + '^{tree}'))
  assert.equal(await git('status', '--porcelain'), '')
})

test('引用锁内失败不写入文件，检出后失败保留现场并冻结重试', { timeout: 60_000 }, async t => {
  const { project, git, file, baseCommit, proposal } = await repository(t)
  const { snapshot, identity } = proposal([change('file.txt', 'modified', 'reviewed\n')])
  const commit = await makeCommit(project, identity, baseCommit, 'merge', snapshot)
  const run = (check: () => Promise<void>, verify: () => Promise<void>) =>
    advanceBranch(project, identity, 'merge', baseCommit, commit, {
      finalCheck: check, beforeWrite: async () => {}, afterWrite: verify,
    })
  await assert.rejects(run(async () => {
    await assert.rejects(git('update-ref', 'refs/heads/main', commit, baseCommit))
    throw new Error('模拟审批过期')
  }, async () => { assert.fail('审批过期不应继续检出') }), /审批过期/)
  assert.equal(await mergeReceipt(project, identity.taskId), undefined)
  assert.equal(await git('rev-parse', 'HEAD'), baseCommit)
  assert.equal(await readFile(file('file.txt'), 'utf8'), 'original\n')
  assert.equal(await git('status', '--porcelain'), '')

  await assert.rejects(run(async () => {}, async () => {
    assert.equal(await readFile(file('file.txt'), 'utf8'), 'reviewed\n')
    throw new Error('模拟写入后核查失败')
  }), /待核查提交.*模拟写入后核查失败/)
  assert.equal(await git('rev-parse', 'HEAD'), baseCommit)
  assert.equal(await git('write-tree'), await git('rev-parse', commit + '^{tree}'))
  assert.deepEqual(await mergeReceipt(project, identity.taskId), {
    status: 'interrupted', pendingCommit: commit, mergeCommit: null, rollbackCommit: null,
  })
  await writeFile(file('file.txt'), 'must keep my local edits\n')
  await assert.rejects(run(async () => {}, async () => {}), { statusCode: 409 })
  assert.equal(await readFile(file('file.txt'), 'utf8'), 'must keep my local edits\n')
  assert.equal(await git('rev-parse', 'HEAD'), baseCommit)
})

test('拒绝目录大小写别名和伪造的同路径合并提交', { timeout: 60_000 }, async t => {
  const { project, preview, proposal, git, file, baseCommit } = await repository(t)
  const alias = await preview([change('src/one.ts', 'added', '1'), change('SRC/two.ts', 'added', '2')])
  assert.match(alias.preview.conflicts.join('\n'), /重名路径/)
  const { identity, snapshot } = proposal([change('file.txt', 'modified', 'ok\n')])
  const approval = await preview(snapshot.files)
  const forged = await makeCommit(project, identity, baseCommit, 'merge', {
    ...snapshot, files: [change('file.txt', 'modified', 'unapproved\n')],
  })
  await assert.rejects(verifyAppliedTree(project, forged, approval.preview.files), /与已确认版本不符/)
  await assert.rejects(verifyMergeCommit(project, { ...identity, reviewId: randomUUID() }, forged, snapshot), /审批/)
  await assert.rejects(verifyMergeCommit(project, identity, forged, {
    ...snapshot, files: [...snapshot.files, change('extra.txt', 'added', '1')],
  }), /文件范围/)
  assert.equal(await readFile(file('file.txt'), 'utf8'), 'original\n')
  assert.equal(await git('rev-parse', 'HEAD'), baseCommit)
  await git('commit', '--allow-empty', '-m', 'unrelated work')
  const drift = await preview(snapshot.files)
  assert.match(drift.preview.conflicts.join(' '), /目标 HEAD 已改变/)
})
