import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir, mkdtempDisposable, readdir, readFile, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {pairStore} from '../server/pair-store.ts'
import {Store} from '../server/store.ts'
import type {Task} from '../server/task-store.ts'
import {git} from '../server/worktrees.ts'
import type {PairRun} from '../shared/pair.ts'
import type {ProjectPreparation} from '../shared/project-preparation.ts'
import type {TestInventory} from '../shared/test-inventory.ts'

test('准备和查看协作结果时核对本机漏项，不上传内容、补写副本或改写上次检查记录', {timeout:60_000}, async t => {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-inventory-'))
  const project = join(temp.path, 'project')
  const dataDir = join(temp.path, 'data')
  const store = new Store(':memory:')
  let app: Awaited<ReturnType<typeof createApp>>
  t.after(async () => {
    await app?.close()
    store.close()
    await temp.remove()
  })
  const deny = t.mock.fn(() => assert.fail('项目清单不能启动助手或上传内容'))
  t.mock.method(globalThis, 'fetch', deny)
  const runtime = {name:'fixture', installed:true, version:'test'}
  const agents = nativeAgents({runtimes:{codex:runtime, antigravity:runtime}, startRun:deny, startWrite:deny})
  await mkdir(dataDir)
  await mkdir(join(project, 'tests'), {recursive:true})
  // 模拟一个会触发本地凭据保护的测试文件，以及另一个被项目自身忽略的文件。
  const marker = 'aB12'.repeat(8)
  const contents = 'password = "' + marker + '"\n'
  await writeFile(join(project, '.gitignore'), '/tests/test_local_*.py\n')
  await writeFile(join(project, 'tests/test_kept.py'), 'def test_kept(): pass\n')
  await writeFile(join(project, 'tests/test_web.py'), contents)
  await writeFile(join(project, 'tests/test_local_one.py'), '# LOCAL_ONLY_ONE\n')
  app = await createApp({store, agents, dataDir, defaultProjectPath:project, desktopRoot:join(temp.path, 'w')})
  const base = '/api/projects/' + store.listProjects()[0].id
  const prepare = base + '/preparation'
  const inspect = async <T extends {testInventory?: TestInventory}>(url: string, missing: string[], payload?: object) => {
    const response = payload ? await app.inject({method:'POST', url, payload}) : await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    assert.ok(!response.body.includes(marker))
    assert.doesNotMatch(response.body, /LOCAL_ONLY_/)
    const value = response.json<T>()
    assert.equal(value.testInventory?.status, 'missing')
    assert.equal(value.testInventory.missingCount, missing.length)
    assert.deepEqual(value.testInventory.samples.toSorted(), missing.toSorted())
    return value
  }
  const excluded = ['tests/test_web.py', 'tests/test_local_one.py']
  const plan = await inspect<ProjectPreparation>(prepare, excluded)
  assert.equal(plan.kind, 'initial')
  assert.ok(plan.files.includes('tests/test_kept.py'))
  assert.ok(plan.excluded.includes('tests/test_web.py'))
  assert.ok(plan.token)
  assert.equal((await inspect<ProjectPreparation>(prepare, excluded, {token:plan.token, confirm:true})).kind, 'ready')
  assert.equal((await inspect<ProjectPreparation>(prepare, excluded)).kind, 'ready')
  const ignoreFile = join(project, '.git/info/exclude')
  const ignoreRules = await readFile(ignoreFile, 'utf8')
  assert.match(ignoreRules, /tests\/test_web\.py/)
  const created = await app.inject({method:'POST', url:base + '/tasks',
    payload:{title:'协作测试', goal:'核对列表刷新', acceptance:'保持现有筛选功能'}})
  assert.equal(created.statusCode, 201, created.body)
  const task = created.json<Task>()
  const url = '/api/tasks/' + task.id
  const approved = await app.inject({method:'POST', url:url + '/approve', payload:{}})
  assert.equal(approved.statusCode, 200, approved.body)
  const copies = approved.json<Task>().workspaces
  assert.equal(copies.length, 2)
  type Result = {testInventory?:TestInventory; pair?:PairRun}
  await inspect<Result>(url + '/competition', excluded)

  // 直接构造既有审查记录。查看历史的实时提示应与历史记录分开。
  const now = new Date().toISOString()
  const binding = {agentId:'codex', model:'fixture', reasoningEffort:null}
  const record: PairRun = {id:randomUUID(), taskId:task.id, writer:binding, reviewer:binding, stage:'passed',
    startedAt:now, finishedAt:now, rounds:[{summary:'已完成', snapshotHash:'a'.repeat(64),
      files:[{path:'page.html', status:'added', patch:'+<p>OK</p>'}],
      review:{verdict:'pass', summary:'静态检查通过', findings:[]}}]}
  pairStore(dataDir).save(record, true)
  const saved = join(dataDir, 'pairs', task.id, 'run.json')
  const previous = await readFile(saved)
  assert.deepEqual((await inspect<Result>(url + '/competition', excluded)).pair, record)
  await writeFile(join(project, 'tests/test_local_two.py'), '# LOCAL_ONLY_TWO\n')
  const latest = await inspect<Result>(url + '/competition', [...excluded, 'tests/test_local_two.py'])
  assert.deepEqual(latest.pair, record)
  assert.deepEqual(await readFile(saved), previous)
  assert.equal(await readFile(ignoreFile, 'utf8'), ignoreRules)
  assert.equal(await readFile(join(project, 'tests/test_web.py'), 'utf8'), contents)
  assert.equal((await git(project, ['rev-parse', 'HEAD'])).trim(), task.baseCommit)
  for (const copy of copies) {
    assert.deepEqual(await readdir(join(copy.path, 'tests')), ['test_kept.py'])
    assert.equal(await git(copy.path, ['status', '--porcelain']), '')
  }
  assert.equal(deny.mock.callCount(), 0)
})
