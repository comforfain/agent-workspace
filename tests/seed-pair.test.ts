import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {link, mkdir, mkdtempDisposable, readFile, realpath, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {captureSnapshot, snapshotHash, type CandidateSnapshot} from '../server/competition-diff.ts'
import {replayFreshCopy,seedPair,validateReplay,validateSeed} from '../server/seed-pair.ts'
import {ensureWorktree, git, inspectBase, workspacePlan} from '../server/worktrees.ts'

type Entry = CandidateSnapshot['files'][number]
const file = (path: string, data = 'new', status: Entry['status'] = 'added'): Entry => {
  const content = Buffer.from(data)
  return {path, content, hash:createHash('sha256').update(content).digest('hex'), mode:'100644', status}
}
function seed(files: Entry[], baseCommit = 'a'.repeat(40)): CandidateSnapshot {
  return {baseCommit, files, hash:snapshotHash(baseCommit, files)}
}

test('接着改拒绝删除、权限变更、越界和别名、损坏或过大的文件', () => {
  assert.doesNotThrow(() => validateSeed(seed([file('页面/入口.html')])))
  for (const path of ['../other','a/../b','/tmp/x','a//b','x\\peer','C:/x','x:stream','dir./file',
    '.git/config','.GIT/HEAD','git~1/x','a/GIT~2/HEAD','nul.md','COM¹.txt','a/lpt2','目录/空格 ','a/.gitmodules','.env']) {
    assert.throws(() => validateSeed(seed([file(path)])), {statusCode:409}, path)
  }
  assert.throws(() => validateSeed(seed([file('ABC'),file('abc')])), /重名/)
  assert.throws(() => validateSeed(seed([file('a'),file('a/b')])), /重名/)
  assert.throws(() => validateSeed(seed([file('Assets/a'),file('assets/b')])), /重名/)
  assert.throws(() => validateSeed(seed([file('x','', 'deleted')])), /删除/)
  assert.throws(() => validateSeed(seed([{...file('x'), mode:'100755'}])), /权限/)
  assert.throws(() => validateSeed(seed([{...file('x'), hash:'0'.repeat(64)}])), /记录/)
  assert.throws(() => validateSeed({...seed([file('x')]), hash:'0'.repeat(64)}), /记录/)
  assert.throws(() => validateSeed(seed([file('x','x'.repeat(4194305))])), /文件太大/)
})

async function setup(root: string) {
  const project = join(root, 'p')
  await mkdir(project)
  await git(project, ['init','-b','main'])
  await git(project, ['config', 'core.autocrlf', 'false'])
  await writeFile(join(project, '.gitignore'), 'skip/\n*.tmp\n')
  await writeFile(join(project, 'first.txt'), 'old')
  await writeFile(join(project, 'last.txt'), 'original')
  await git(project, ['add','--','.gitignore','first.txt','last.txt'])
  await git(project, ['commit','-m','base'], ['-c','user.name=QA','-c','user.email=test@localhost','-c','commit.gpgsign=false'])
  const base = await inspectBase(project)
  const plan = workspacePlan(join(root, 'w'), randomUUID(), 'A')
  await ensureWorktree(project, base, plan)
  return {project, base, plan}
}

test('重建时忽略规则不能阻止已跟踪文件恢复，也不能放行被忽略的新增文件', {timeout:60000}, async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'sp-'))
  const {project, base, plan} = await setup(tmp.path)
  await writeFile(join(project,'.git','info','exclude'),'first.txt\n')
  const change = file('first.txt','restored','modified')
  await assert.rejects(replayFreshCopy(project,plan,seed([change,file('skip/ignored')],base)),/忽略/)
  assert.equal(await readFile(join(plan.path,'first.txt'),'utf8'),'old')
  const snapshot = seed([change],base)
  await validateReplay(project,snapshot)
  await replayFreshCopy(project,plan,snapshot)
  assert.deepEqual(await captureSnapshot(project,plan,base),snapshot)
  assert.equal(await readFile(join(project,'first.txt'),'utf8'),'old')
})

test('新 A 继承完整改动，源 B 和原项目保留，已改过的新副本不会被覆盖', {timeout:60000}, async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'sp-'))
  const {project, base, plan} = await setup(tmp.path)
  const source = workspacePlan(join(tmp.path, 'w'), randomUUID(), 'B')
  await ensureWorktree(project, base, source)
  await writeFile(join(source.path, 'first.txt'), '修改\r\n')
  await mkdir(join(source.path, '子目录'))
  await writeFile(join(source.path, '子目录', 'image.bin'), Buffer.from([0, 251, 12]))
  await writeFile(join(source.path, '子目录', 'empty.txt'), '')
  const snapshot = await captureSnapshot(project, source, base)
  await assert.rejects(seedPair(project, source, base, snapshot), /版本/)
  await assert.rejects(seedPair(project, plan, 'b'.repeat(40), snapshot), /版本/)
  await seedPair(project, plan, base, snapshot)
  assert.deepEqual(await captureSnapshot(project, plan, base), snapshot)
  assert.deepEqual(await captureSnapshot(project, source, base), snapshot)
  assert.equal(await readFile(join(project, 'first.txt'), 'utf8'), 'old')
  await assert.rejects(seedPair(project, plan, base, snapshot), /已经有改动/)
})

test('整批预检拒绝不符的文件、权限、忽略规则、目录联接和硬链接，先前文件不被部分覆盖', {timeout:60000}, async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'sp-'))
  const {project, base, plan} = await setup(tmp.path)
  const trySeed = (last: Entry) => seedPair(project, plan, base, seed([file('first.txt','changed','modified'), last], base))
  await assert.rejects(trySeed(file('last.txt')), /记录/)
  await assert.rejects(trySeed(file('last.txt','original','modified')), /发生了变化/)
  await assert.rejects(trySeed({...file('last.txt','y','modified'),mode:'100755'}), /权限/)
  await assert.rejects(trySeed(file('skip/not-written')), /忽略/)
  assert.equal(await readFile(join(plan.path,'first.txt'),'utf8'), 'old')
  await link(join(plan.path, 'last.txt'), join(tmp.path,'outside.txt'))
  await assert.rejects(trySeed(file('last.txt','y','modified')), /指向了别处/)
  assert.equal(await readFile(join(tmp.path,'outside.txt'),'utf8'), 'original')
  await link(join(project, 'last.txt'), join(plan.path,'private.tmp'))
  await assert.rejects(trySeed(file('private.tmp')))
  await symlink(project, join(plan.path, 'skip'), 'junction')
  await assert.rejects(trySeed(file('skip/new')))
  assert.equal(await readFile(join(plan.path,'first.txt'),'utf8'), 'old')
  assert.equal(await readFile(join(project,'last.txt'),'utf8'), 'original')
  await assert.rejects(readFile(join(project,'new')), {code:'ENOENT'})
})
