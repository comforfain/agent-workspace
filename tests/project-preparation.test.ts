import assert from 'node:assert/strict'
import {mkdir,mkdtempDisposable,readFile,readdir,realpath,unlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {prepareProject} from '../server/project-preparation.ts'
import {git,inspectBase} from '../server/worktrees.ts'

const tmp = async () => mkdtempDisposable(join(await realpath(tmpdir()), 'project-ready-'))
const names = async (path: string) => (await git(path,['ls-tree','-rz','--name-only','HEAD'])).split('\0').filter(Boolean)
const save = async (path: string) => {
  const plan = await prepareProject(path)
  assert.ok(plan.token, JSON.stringify(plan))
  assert.equal((await prepareProject(path,plan.token)).kind, 'ready')
  return inspectBase(path)
}

test('导入已有文件只保存核对过的源码，忽略项原样留下，不更改项目的忽略文件', async () => {
  await using temp = await tmp()
  const path = join(temp.path,'已有程序 01')
  await mkdir(join(path,'node_modules'),{recursive:true})
  const fixtures = new Map([
    ['.gitignore','notes.md\n'],['应用 [a].ts','const page = 42\n'],['.env','SECRET=hidden'],
    ['notes.md','personal'],['node_modules/demo.js','dependency'],['设置.ini','PASSWORD="raw-secret-1988"'],
  ])
  for (const [name,content] of fixtures) await writeFile(join(path,name),content)
  const plan = await prepareProject(path)
  assert.equal(plan.kind,'initial')
  assert.deepEqual(plan.files,['.gitignore','应用 [a].ts'])
  assert.deepEqual(plan.excluded.sort(),['.env','node_modules/','设置.ini'])
  assert.ok(!JSON.stringify(plan).includes('raw-secret'))
  assert.ok(!(await readdir(path)).includes('.git'))
  assert.equal((await prepareProject(path,plan.token)).kind,'ready')
  assert.deepEqual(await names(path),plan.files)
  await inspectBase(path)
  for (const [name,content] of fixtures) assert.equal(await readFile(join(path,name),'utf8'),content)
  assert.equal((await git(path,['remote'])).trim(),'')
})

test('预览后改动文件或替换分支会失效，空目录与全部排除严格区分', async () => {
  await using temp = await tmp()
  const root = temp.path
  const empty = await prepareProject(root)
  await writeFile(join(root,'.env'),'private')
  await assert.rejects(prepareProject(root,empty.token),/重新检查/)
  assert.equal((await prepareProject(root)).kind,'blocked')
  const file = join(root,'page.ts')
  await writeFile(file,'first')
  const plan = await prepareProject(root)
  await writeFile(file,'other')
  await assert.rejects(prepareProject(root,plan.token),/重新检查/)
  assert.ok(!(await readdir(root)).includes('.git'))
  const base = await save(root)
  await writeFile(file,'next')
  const updated = await prepareProject(root)
  await git(root,['switch','-c','different'])
  await assert.rejects(prepareProject(root,updated.token),/重新检查/)
  assert.equal((await git(root,['rev-parse','HEAD'])).trim(),base)
  assert.equal(await readFile(file,'utf8'),'next')
})

test('在用户已有的分支记录修改、已暂存的新增和已删除项，不覆盖部分暂存', async () => {
  await using temp = await tmp()
  const root = temp.path, file = join(root,'demo.ts')
  await git(root,['init','-q','-b','development','--template='])
  await writeFile(file,'one')
  await writeFile(join(root,'old.txt'),'gone')
  const base = await save(root)
  await writeFile(file,'two')
  await git(root,['add','demo.ts'])
  await writeFile(file,'three')
  assert.equal((await prepareProject(root)).kind,'blocked')
  assert.equal(await git(root,['show',':demo.ts']),'two')
  await git(root,['add','demo.ts'])
  await writeFile(join(root,'new.ts'),'new')
  await unlink(join(root,'old.txt'))
  const plan = await prepareProject(root)
  assert.equal(plan.kind,'changes')
  assert.deepEqual(plan.deleted,['old.txt'])
  assert.equal(plan.branch,'development')
  assert.equal((await prepareProject(root,plan.token)).kind,'ready')
  assert.notEqual(await inspectBase(root),base)
  assert.deepEqual(await names(root),['demo.ts','new.ts'])
  assert.equal(await git(root,['show','HEAD:demo.ts']),'three')
  assert.equal((await git(root,['rev-parse','HEAD^'])).trim(),base)
})

test('分支锁冲突不留下新忽略规则或覆盖原索引，嵌套目录不自动建仓', async () => {
  await using temp = await tmp()
  const root = temp.path
  await writeFile(join(root,'readme.md'),'one')
  const base = await save(root)
  await mkdir(join(root,'sub'))
  assert.equal((await prepareProject(join(root,'sub'))).kind,'blocked')
  await writeFile(join(root,'readme.md'),'two')
  await writeFile(join(root,'.env'),'private')
  const original = await readFile(join(root,'.git','index'))
  const plan = await prepareProject(root)
  const lock = join(root,'.git','refs','heads','main.lock')
  await writeFile(lock,'in use')
  await assert.rejects(prepareProject(root,plan.token))
  assert.equal((await git(root,['rev-parse','HEAD'])).trim(),base)
  assert.deepEqual(await readFile(join(root,'.git','index')),original)
  assert.match(await git(root,['status','--porcelain']),/\?\? \.env/)
  assert.equal(await readFile(lock,'utf8'),'in use')
})
