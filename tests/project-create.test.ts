import assert from 'node:assert/strict'
import {mkdir, mkdtempDisposable, readdir, readFile, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {prepareProject} from '../server/project-preparation.ts'
import {Store} from '../server/store.ts'
import {projectNameError} from '../shared/project-name.ts'

const headers = {host:'127.0.0.1:9899', origin:'http://127.0.0.1:9899'}
const url = '/api/projects/create'
const tempFolder = async () => mkdtempDisposable(join(await realpath(tmpdir()), 'aw-create-'))

async function fixture() {
  const store = new Store(':memory:')
  const fake = {name:'test', installed:false, version:null}
  const unused = (): never => assert.fail('新建项目不应调用助手')
  const agents = nativeAgents({runtimes:{codex:fake,antigravity:fake}, startRun:unused, startWrite:unused})
  const app = await createApp({store, agents})
  const create = (parentPath:string, name:unknown) =>
    app.inject({method:'POST', url, headers, payload:{parentPath, name}})
  return {app, store, create, async [Symbol.asyncDispose]() {await app.close(); store.close()}}
}

test('在选定的保存位置创建独立的空目录并登记，准备项目仍需另行确认', async () => {
  await using temp = await tempFolder()
  await using f = await fixture()
  const name = "Tom's 书店 & 清单 🚀"
  await writeFile(join(temp.path, '保留.txt'), '原文')
  const response = await f.create(temp.path, name)
  assert.equal(response.statusCode, 201, response.body)
  const project = response.json()
  assert.ok(project.id)
  assert.deepEqual(project, {id:project.id, name, path:join(temp.path, name)})
  assert.deepEqual((await f.app.inject('/api/state')).json().projects, [project])
  assert.deepEqual(f.store.listSessions(), [])
  assert.deepEqual(f.store.tasks.list(project.id), [])
  assert.deepEqual(await readdir(project.path), [])
  assert.equal((await prepareProject(project.path)).kind, 'empty')
  assert.deepEqual(await readdir(project.path), [])
  assert.equal(await readFile(join(temp.path, '保留.txt'), 'utf8'), '原文')
})

test('名称只能占一层，拒绝控制字符、尾点、保留名以及无效输入，不自动改写名称', async () => {
  await using temp = await tempFolder()
  await using f = await fixture()
  const parent = join(temp.path, '指定位置')
  await mkdir(parent)
  for (const name of ['', '  ', ' leading', '尾空格 ', '.', '..', 'abc.', '../越界', '子\\项目', 'C:目录', 'a<b',
    'x"y', 'a?b', 'a|b', 'a*b', 'x\0y', 'x\ny', '\ud800', 'CON', 'PRN ', 'NuL.txt', 'aux .md', 'Com¹', 'LPT2.ini',
    'CONIN$', 'CONOUT$.txt', '.GiT', 'x'.repeat(256), null, 5, {}]) {
    const response = await f.create(parent, name)
    assert.equal(response.statusCode, 400, JSON.stringify(name))
    if (typeof name === 'string') assert.equal(response.json().error, projectNameError(name), name)
  }
  for (const name of ['新项目', 'COM10', 'plan.2026', 'a'.repeat(255)]) assert.equal(projectNameError(name), undefined)
  assert.deepEqual(await readdir(temp.path), ['指定位置'])
  assert.deepEqual(await readdir(parent), [])
  assert.deepEqual(f.store.listProjects(), [])
})

test('只接受本机网页的明确请求，保存位置必须是已存在的完整目录', async () => {
  await using temp = await tempFolder()
  await using f = await fixture()
  const payload = {parentPath:temp.path, name:'新项目'}
  for (const origin of [undefined, 'https://example.com', 'http://127.0.0.1:1234']) {
    const res = await f.app.inject({method:'POST', url, headers:origin ? {...headers, origin} : {host:headers.host}, payload})
    assert.equal(res.statusCode, 403)
  }
  for (const body of [{}, {name:payload.name}, {parentPath:temp.path}, {...payload, overwrite:true}]) {
    assert.equal((await f.app.inject({method:'POST', url, headers, payload:body})).statusCode, 400)
  }
  const file = join(temp.path, '文件')
  await writeFile(file, '内容')
  for (const parent of ['', '相对路径', join(temp.path, '没有这个目录', '下一层'), file,
    ...(process.platform === 'win32' ? ['C:项目', temp.path.slice(2)] : [])]) {
    assert.equal((await f.create(parent, payload.name)).statusCode, 400, parent)
  }
  assert.deepEqual(await readdir(temp.path), ['文件'])
  assert.deepEqual(f.store.listProjects(), [])
})

test('同名目录即使为空也不复用，同名文件和旧登记都不覆盖', async () => {
  await using temp = await tempFolder()
  await using f = await fixture()
  const file = join(temp.path, '文件')
  await mkdir(join(temp.path, '空目录'))
  await writeFile(file, '保留')
  const prior = f.store.addProject(join(temp.path, '已移动'))
  for (const name of ['文件', '空目录', '已移动']) {
    const result = await f.create(temp.path, name)
    assert.equal(result.statusCode, 409, result.body)
    assert.match(result.json().error, /同名|已添加|已有|已经添加/)
  }
  assert.deepEqual((await readdir(temp.path)).sort(), ['文件','空目录'])
  assert.equal(await readFile(file, 'utf8'), '保留')
  assert.deepEqual(f.store.listProjects(), [prior])
})

test('登记已有空目录也要明确的本机来源，且仅接受路径', async () => {
  await using temp = await tempFolder()
  await using f = await fixture()
  const url = '/api/projects/from-empty'
  const payload = {path:temp.path}
  for (const origin of [undefined, 'https://example.com', 'http://127.0.0.1:1234']) {
    const response = await f.app.inject({method:'POST', url, headers:origin ? {...headers,origin} : {host:headers.host}, payload})
    assert.equal(response.statusCode, 403)
  }
  const extra = await f.app.inject({method:'POST', url, headers, payload:{...payload, overwrite:true}})
  assert.equal(extra.statusCode, 400)
  assert.deepEqual(f.store.listProjects(), [])
  const added = await f.app.inject({method:'POST', url, headers, payload})
  assert.equal(added.statusCode, 201, added.body)
  assert.equal(added.json().path, temp.path)
  assert.deepEqual(await readdir(temp.path), [])
})

test('并发创建同一目录只有一次成功，不同保存位置允许同名项目', async () => {
  await using temp = await tempFolder()
  await using f = await fixture()
  const other = join(temp.path, '其他')
  await mkdir(other)
  const responses = await Promise.all([f.create(temp.path, '新项目'), f.create(temp.path, '新项目')])
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [201,409])
  assert.equal((await f.create(other, '新项目')).statusCode, 201)
  assert.deepEqual(f.store.listProjects().map(p => p.path), [join(temp.path, '新项目'), join(other, '新项目')])
})

test('保存位置在 Git 项目或副本中时，创建前提示换位置，不留下空目录', async () => {
  await using temp = await tempFolder()
  await using f = await fixture()
  for (const type of ['项目', '副本']) {
    const root = join(temp.path, type)
    const nested = join(root, '上层', '内层')
    await mkdir(nested, {recursive:true})
    if (type === '项目') await mkdir(join(root, '.git'))
    else await writeFile(join(root, '.git'), 'gitdir: 外部记录')
    const response = await f.create(nested, '新项目')
    assert.equal(response.statusCode, 409)
    assert.match(response.json().error, /其他位置|其他文件夹|项目外/)
    const empty = await f.app.inject({method:'POST', url:'/api/projects/from-empty', headers, payload:{path:nested}})
    assert.equal(empty.statusCode, 409)
    assert.match(empty.json().error, /项目外/)
    assert.deepEqual(await readdir(nested), [])
  }
  assert.deepEqual(f.store.listProjects(), [])
})

test('目录建好后登记失败会保留现场，允许用户再选择这个空目录，不暴露内部错误', async t => {
  await using temp = await tempFolder()
  await using f = await fixture()
  const save = t.mock.method(f.store, 'addProject', () => {throw new Error('PRIVATE_DATABASE')})
  const result = await f.create(temp.path, '新项目')
  assert.equal(result.statusCode, 409)
  assert.match(result.json().error, /文件夹.*空文件夹/)
  assert.doesNotMatch(result.json().error, /PRIVATE_DATABASE/)
  const path = join(temp.path, '新项目')
  assert.deepEqual(await readdir(path), [])
  assert.deepEqual(f.store.listProjects(), [])
  save.mock.restore()
  const retry = await f.app.inject({method:'POST', url:'/api/projects/from-empty', headers, payload:{path}})
  assert.equal(retry.statusCode, 201, retry.body)
  assert.equal(retry.json().path, path)
})
