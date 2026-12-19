import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {lstat, mkdir, mkdtempDisposable, readFile, readdir, realpath, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {checkRebuild, rebuildCopy} from '../server/copy-rebuild.ts'
import {desktopPlan, git, inspectWorktree, iterationPlan, workspacePlan} from '../server/worktrees.ts'

const identity = ['-c','user.name=test','-c','user.email=test@localhost']
const absent = (path:string) => assert.rejects(lstat(path),{code:'ENOENT'})
const blocked = {statusCode:409}

async function commit(project:string, message:string) {
  await git(project,['add','--','.'])
  await git(project,['commit','--no-gpg-sign','-m',message],identity)
  return (await git(project,['rev-parse','HEAD'])).trim()
}

async function fixture(root:string, attributes?:string) {
  const project = join(root,'原 项目')
  const roots = {dataDir:join(root,'data'),desktopRoot:join(root,'desktop')}
  const id = randomUUID()
  await mkdir(project)
  await git(project,['init','--quiet','--template=','--initial-branch=main'])
  await writeFile(join(project,'原文.txt'),'开始')
  if (attributes) await writeFile(join(project,'.gitattributes'),attributes)
  const baseCommit = await commit(project,'起点')
  const copy = {...desktopPlan(roots.desktopRoot,id,project,'B'),id,baseCommit,slot:'B' as const}
  await git(project,['branch',copy.branch,baseCommit])
  return {project,roots,copy,check:()=>checkRebuild(project,copy,roots),rebuild:()=>rebuildCopy(project,copy,roots)}
}

test('只读预检后从原分支重建，保留已前进的项目、未提交内容和相邻工作树',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-rebuild-'))
  const {project,roots,copy,check,rebuild} = await fixture(tmp.path)
  const other = desktopPlan(roots.desktopRoot,copy.id,project,'A')
  await git(project,['worktree','add','-b',other.branch,'--',other.path,copy.baseCommit])
  await writeFile(join(other.path,'原文.txt'),'A 的改动')
  await writeFile(join(project,'原文.txt'),'后来提交')
  const head = await commit(project,'主分支前进')
  await writeFile(join(project,'原文.txt'),'还没提交')
  const hooks = join(tmp.path,'hooks')
  await mkdir(hooks)
  await writeFile(join(hooks,'post-checkout'),'#!/bin/sh\nexit 17\n',{mode:0o755})
  await git(project,['config','--local','core.hooksPath',hooks])
  const before = await git(project,['worktree','list','--porcelain','-z'])
  await check()
  assert.equal(await git(project,['worktree','list','--porcelain','-z']),before)
  await absent(dirname(copy.path))
  await rebuild()
  assert.deepEqual(await inspectWorktree(project,copy),{head:copy.baseCommit,changedFiles:[]})
  assert.equal(await readFile(join(copy.path,'原文.txt'),'utf8'),'开始')
  assert.equal((await git(project,['rev-parse','HEAD'])).trim(),head)
  assert.equal(await readFile(join(project,'原文.txt'),'utf8'),'还没提交')
  assert.equal(await readFile(join(other.path,'原文.txt'),'utf8'),'A 的改动')
  await assert.rejects(rebuild(),blocked)
})

test('原分支不存在、基准变化、同名标签、路径越界或目录联接均拒绝',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-rebuild-'))
  const {project,roots,copy,check} = await fixture(tmp.path)
  const id = randomUUID()
  const missing = {...iterationPlan(roots.desktopRoot,project,id),id,slot:'web' as const,baseCommit:copy.baseCommit}
  await assert.rejects(checkRebuild(project,missing,roots),/原分支/)
  await assert.rejects(checkRebuild(project,{...copy,baseCommit:'1'.repeat(40)},roots),/原分支/)
  await assert.rejects(checkRebuild(project,{...copy,path:tmp.path},roots),blocked)
  const nested = {...copy,...desktopPlan(project,copy.id,project,'B')}
  await assert.rejects(checkRebuild(project,nested,{...roots,desktopRoot:project}),blocked)
  await git(project,['tag',copy.branch,copy.baseCommit])
  await assert.rejects(check(),/原分支/)
  const external = join(tmp.path,'outside')
  await mkdir(external)
  await symlink(external,roots.desktopRoot,process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(rebuildCopy(project,copy,roots),/目录缺失/)
  assert.deepEqual(await readdir(external),[])
})

test('预检后出现的空目录和同名文件均不复用，原分支加锁后也不能写入',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-rebuild-'))
  const {project,roots,copy,check,rebuild} = await fixture(tmp.path)
  await check()
  await mkdir(copy.path,{recursive:true})
  await assert.rejects(rebuild(),blocked)
  assert.deepEqual(await readdir(copy.path),[])
  const legacy = {...copy,...workspacePlan(join(roots.dataDir,'worktrees'),copy.id,'B')}
  await mkdir(dirname(legacy.path),{recursive:true})
  await writeFile(legacy.path,'文件保留')
  await assert.rejects(rebuildCopy(project,legacy,roots),blocked)
  assert.equal(await readFile(legacy.path,'utf8'),'文件保留')
  const other = {dataDir:join(tmp.path,'other')}
  const plan = {...copy,...workspacePlan(join(other.dataDir,'worktrees'),copy.id,'B')}
  await writeFile(join(project,'.git','refs','heads',copy.branch+'.lock'),'locked')
  await assert.rejects(rebuildCopy(project,plan,other),/正在使用/)
  await absent(other.dataDir)
})

test('分支在别处已签出并锁定，或目标位置已有残留登记时均拒绝',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-rebuild-'))
  const {project,roots,copy,rebuild} = await fixture(tmp.path)
  const other = join(tmp.path,'另一位置')
  await git(project,['worktree','add','--',other,copy.branch])
  await git(project,['worktree','lock','--reason','保留',other])
  await assert.rejects(rebuild(),/工作树登记/)
  await absent(copy.path)
  const id = randomUUID()
  const stale = {...desktopPlan(roots.desktopRoot,id,project,'C'),id,slot:'C' as const,baseCommit:copy.baseCommit}
  await git(project,['branch',stale.branch,stale.baseCommit])
  const registration = join(project,'.git','worktrees','stale')
  await mkdir(registration)
  await assert.rejects(checkRebuild(project,stale,roots),/工作树登记/)
  await writeFile(join(registration,'commondir'),'../..\n')
  await writeFile(join(registration,'HEAD'),stale.baseCommit+'\n')
  const backlink = join(stale.path,'.git')+'\n'
  await writeFile(join(registration,'gitdir'),backlink)
  await assert.rejects(rebuildCopy(project,stale,roots),/工作树登记/)
  await absent(stale.path)
  assert.equal(await readFile(join(registration,'gitdir'),'utf8'),backlink)
})

test('主项目已移除过滤器属性时也要检查原版本，拒绝触发外部转换',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-rebuild-'))
  const {project,copy,rebuild} = await fixture(tmp.path,'*.txt filter=workspace-test\n')
  await writeFile(join(project,'.gitattributes'),'*.txt -filter\n')
  await commit(project,'移除转换')
  await git(project,['config','--local','filter.workspace-test.smudge','exit 17'])
  await assert.rejects(rebuild(),/外部文件转换/)
  await absent(dirname(copy.path))
  await absent(join(project,'.git','worktrees'))
})

test('稀疏检出和指向主分支的符号引用都不满足完整重建条件',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-rebuild-'))
  const {project,roots,copy,rebuild} = await fixture(tmp.path)
  const id = randomUUID()
  const linked = {...iterationPlan(roots.desktopRoot,project,id),id,slot:'web' as const,baseCommit:copy.baseCommit}
  await git(project,['symbolic-ref','refs/heads/'+linked.branch,'refs/heads/main'])
  await assert.rejects(checkRebuild(project,linked,roots),/原分支/)
  await git(project,['config','--local','core.sparseCheckout','true'])
  await assert.rejects(rebuild(),/稀疏检出/)
  await absent(roots.desktopRoot)
})
