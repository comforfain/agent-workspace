import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {lstat, mkdir, mkdtempDisposable, readFile, realpath, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {inspectCopy as inspectAndMeasure} from '../server/copy-inspection.ts'
import {desktopPlan, git, iterationPlan, workspacePlan} from '../server/worktrees.ts'

const identity = ['-c','user.name=test','-c','user.email=test@localhost']
const inspectCopy = async (...args:Parameters<typeof inspectAndMeasure>) => (await inspectAndMeasure(...args)).state

async function fixture(root:string) {
  const project = join(root,'项目')
  const roots = {dataDir:join(root,'data'),desktopRoot:join(root,'desktop')}
  await mkdir(join(project,'src'),{recursive:true})
  await writeFile(join(project,'src','file.txt'),'原内容')
  await writeFile(join(project,'.gitignore'),'*.log\ncache\n')
  await git(project,['init','--quiet','--template=','--initial-branch=main'])
  await git(project,['add','--','.'])
  await git(project,['commit','--no-gpg-sign','-m','起点'],identity)
  const baseCommit = (await git(project,['rev-parse','HEAD'])).trim()
  async function create(slot:'A'|'B'|'C'|'web', legacy = false) {
    const id = randomUUID()
    const plan = slot === 'web' ? iterationPlan(roots.desktopRoot,project,id)
      : legacy && slot !== 'C' ? workspacePlan(join(roots.dataDir,'worktrees'),id,slot)
      : desktopPlan(roots.desktopRoot,id,project,slot)
    await git(project,['worktree','add','-b',plan.branch,'--',plan.path,baseCommit])
    const copy = {...plan,id,slot,baseCommit}
    return {...copy, file:join(plan.path,'src','file.txt'), inspect:()=>inspectCopy(project,copy,roots)}
  }
  return {project,roots,create}
}

test('先验证服务端受管位置，再区分缺失、目录被占用和路径重定向',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-'))
  const project = join(tmp.path,'项目'), roots = {dataDir:tmp.path}
  const id = randomUUID(), baseCommit = 'f'.repeat(40)
  const copy = {...desktopPlan(join(tmp.path,'worktrees'),id,project,'C'),id,baseCommit,slot:'C' as const}
  const inspect = (patch:Partial<typeof copy> = {}) => inspectCopy(project,{...copy,...patch},roots)
  assert.equal(await inspect(),'missing')
  for (const patch of [{path:project},{branch:'main'},{id:randomUUID()},{baseCommit:'HEAD'}]) {
    assert.equal(await inspect(patch),'invalid')
  }
  await mkdir(dirname(copy.path),{recursive:true})
  await mkdir(project)
  await symlink(project,copy.path,process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await inspect(),'invalid')
  const web = {...iterationPlan(join(tmp.path,'worktrees'),project,id),id,baseCommit,slot:'web' as const}
  await mkdir(dirname(web.path),{recursive:true})
  assert.equal(await inspectCopy(project,{...web,branch:'main'},roots),'invalid')
  await writeFile(web.path,'同名文件')
  assert.equal(await inspectCopy(project,web,roots),'invalid')
})

test('有效副本正常核对，不刷新索引，不解除 Git 锁定',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-'))
  const {project,create,roots} = await fixture(tmp.path)
  const copy = await create('A',true)
  assert.equal(await inspectCopy(join(tmp.path,'项目已移动'),copy,roots),'unknown')
  const other = join(tmp.path,'别的项目')
  await mkdir(other)
  await git(other,['init','--quiet','--template=','--initial-branch=main'])
  assert.equal(await inspectCopy(other,copy,roots),'invalid')
  const index = join((await git(copy.path,['rev-parse','--absolute-git-dir'])).trim(),'index')
  const before = await lstat(index,{bigint:true})
  assert.equal(await copy.inspect(),'clean')
  assert.equal((await lstat(index,{bigint:true})).mtimeNs,before.mtimeNs)
  await git(project,['worktree','lock','--reason','保留',copy.path])
  assert.equal(await copy.inspect(),'unknown')
  assert.equal((await readFile(join(dirname(index),'locked'),'utf8')).trim(),'保留')
})

test('新增、被忽略文件和空目录都不能判为干净',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-'))
  const {create} = await fixture(tmp.path)
  const copy = await create('web')
  await writeFile(join(copy.path,'notes.txt'),'新内容')
  assert.equal(await copy.inspect(),'modified')
  const ignored = await create('C')
  await writeFile(join(ignored.path,'src','notes.log'),'被忽略的本地记录')
  assert.equal(await ignored.inspect(),'modified')
  const empty = await create('B')
  await mkdir(join(empty.path,'cache'))
  assert.equal(await empty.inspect(),'modified')
})

test('识别工作区修改、只有暂存区保留的修改以及已提交的修改',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-'))
  const {create} = await fixture(tmp.path)
  const copy = await create('B')
  await writeFile(copy.file,'只在副本里')
  assert.equal(await copy.inspect(),'modified')
  await git(copy.path,['add','--','src/file.txt'])
  await writeFile(copy.file,'原内容')
  assert.equal(await copy.inspect(),'modified')
  await writeFile(copy.file,'只在副本里')
  await git(copy.path,['commit','--no-gpg-sign','-m','修改'],identity)
  assert.equal(await copy.inspect(),'modified')
  await git(copy.path,['branch','-m','renamed'])
  assert.equal(await copy.inspect(),'invalid')
})

test('跳过检查和假设不变的索引标记均阻止干净判定',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-'))
  const {create} = await fixture(tmp.path)
  for (const flag of ['--skip-worktree','--assume-unchanged']) {
    const copy = await create('A')
    await git(copy.path,['update-index',flag,'--','src/file.txt'])
    await writeFile(copy.file,'不应被遗漏')
    assert.equal(await copy.inspect(),'unknown')
  }
})

test('被忽略的目录联接不跟随，错误的 Git 反向登记不认可',async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-copy-'))
  const {project,create} = await fixture(tmp.path)
  const copy = await create('C')
  await symlink(project,join(copy.path,'cache'),process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await copy.inspect(),'unknown')
  const admin = (await git(copy.path,['rev-parse','--absolute-git-dir'])).trim()
  await writeFile(join(admin,'gitdir'),join(project,'.git')+'\n')
  assert.equal(await copy.inspect(),'invalid')
})
