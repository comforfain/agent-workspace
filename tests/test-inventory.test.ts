import assert from 'node:assert/strict'
import {mkdir, mkdtempDisposable, readFile, readdir, realpath, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {inspectTestInventory} from '../server/test-inventory.ts'
import {git} from '../server/worktrees.ts'

const scratch = async () => mkdtempDisposable(join(await realpath(tmpdir()), 'aw-test-list-'))
const empty = {status:'complete', missingCount:0, samples:[]}
const uncertain = {...empty, status:'unknown'}

async function file(root: string, path: string, text = 'not executable') {
  await mkdir(dirname(join(root, path)), {recursive:true})
  await writeFile(join(root, path), text)
}
async function save(root: string) {
  await git(root,['commit','-qm','fixture'],
    ['-c','user.name=Tester','-c','user.email=test@localhost','-c','commit.gpgsign=false'])
  return (await git(root,['rev-parse','HEAD'])).trim()
}

test('既有项目识别两种 Git 忽略规则，工作台不改索引或项目', async () => {
  await using tmp = await scratch()
  const root = tmp.path
  await git(root,['init','-q','--template=','-b','main'])
  await file(root,'.gitignore','tests/test_web.py\ntmp/\n')
  await file(root,'.git/info/exclude','/tests/test_llm.py\n')
  for (const name of ['tests/test_web.py','tests/test_llm.py','tests/test_kept.py',
    'tests/__init__.py','tmp/other-project/tests/test_api.py']) await file(root,name)
  await git(root,['add','--','.gitignore','tests/test_kept.py','tests/__init__.py'])
  const head = await save(root)
  const index = await readFile(join(root,'.git/index'))
  const expected = {status:'missing',missingCount:2,samples:['tests/test_llm.py','tests/test_web.py']}
  assert.deepEqual(await inspectTestInventory(root),expected)
  assert.deepEqual(await inspectTestInventory(root,undefined,[],head),expected)
  assert.deepEqual(await readFile(join(root,'.git/index')),index)
  assert.equal((await git(root,['status','--porcelain'])).trim(),'')
})

test('初次准备按即将保存的文件核对，排除整目录和单个测试，不建仓、不读取源码', async () => {
  await using tmp = await scratch()
  const root = tmp.path
  const tests = ['tests/test_one.py','tests/test_two.py','tests/old/case.spec.ts','src/处理器_test.go']
  for (const name of tests) await file(root,name,'private test material')
  await file(root,'.gitignore','tests/test_two.py\n')
  const original = await readdir(root)
  const report = await inspectTestInventory(root,['tests/test_one.py','tests/old/'],
    ['.gitignore','tests/test_one.py','tests/old/case.spec.ts','src/处理器_test.go'])
  assert.deepEqual(report,{status:'missing',missingCount:3,samples:tests.slice(0,3).sort()})
  assert.deepEqual(await readdir(root),original)
  assert.deepEqual(await inspectTestInventory(root,[],tests),empty)
  assert.deepEqual(await inspectTestInventory(root,[]),uncertain)
  assert.deepEqual(await inspectTestInventory(root),uncertain)
})

test('对照历史版本时忽略后来已提交或候选自带的测试，保留未跟踪的漏项', async () => {
  await using tmp = await scratch()
  const root = tmp.path
  await git(root,['init','-q','-b','main','--template='])
  await file(root,'tests/test_initial.py')
  await git(root,['add','tests/test_initial.py'])
  const base = await save(root)
  await file(root,'tests/test_added.py')
  await git(root,['add','tests/test_added.py'])
  await save(root)
  await file(root,'tests/test_local.py')
  await file(root,'tests/test_web_ui_races.js')
  await git(root,['add','tests/test_web_ui_races.js'])
  const expected = {status:'missing',missingCount:1,samples:['tests/test_local.py']}
  assert.equal((await inspectTestInventory(root)).missingCount,2)
  assert.deepEqual(await inspectTestInventory(root,undefined,['tests/test_web_ui_races.js'],base),expected)
  assert.deepEqual(await inspectTestInventory(root,[],['tests/test_web_ui_races.js']),expected)
  assert.deepEqual(await inspectTestInventory(root,[],['tests/test_local.py','tests/test_web_ui_races.js']),empty)
  for (const stale of ['--help','1'.repeat(40)]) {
    assert.deepEqual(await inspectTestInventory(root,undefined,[],stale),uncertain)
  }
})

test('不遍历依赖、缓存、嵌套仓库和目录链接，不暴露私密文件名，样例数量有上限', async () => {
  await using tmp = await scratch()
  const root = join(tmp.path,'project')
  for (const folder of ['node_modules','.venv','.git-credentials','secrets','build','vendor','nested']) {
    await file(root,folder + '/tests/test_ignored.py')
  }
  await mkdir(join(root,'nested/.git'))
  await file(tmp.path,'other/test_linked.py')
  await symlink(join(tmp.path,'other'),join(root,'linked'),process.platform === 'win32' ? 'junction' : 'dir')
  await file(root,'test_password.py')
  const names = ['a.test.js','b.spec.tsx','c.test.mjs','d_test.rb','e_test.py','f_test.go']
  for (const name of names) await file(root,name)
  assert.deepEqual(await inspectTestInventory(root,[],[]),
    {status:'missing',missingCount:names.length+1,samples:names.slice(0,4)})
  assert.deepEqual(await inspectTestInventory(join(root,'linked'),[],[]),uncertain)
})

test('扫描到达深度限制或目录已消失时明确报告未核对', async () => {
  await using tmp = await scratch()
  await file(tmp.path,'x/'.repeat(25)+'test_inside.py')
  assert.deepEqual(await inspectTestInventory(tmp.path,[],[]),uncertain)
  assert.deepEqual(await inspectTestInventory(join(tmp.path,'missing'),[],[]),uncertain)
})
