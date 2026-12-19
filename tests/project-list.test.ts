import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs, {existsSync, linkSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createProjectList} from '../server/project-list.ts'

const temp = () => mkdtempDisposableSync(join(tmpdir(), 'aw-project-list-'))
const snapshot = (id: string) => JSON.stringify({version:1, removedProjectIds:[id]})
const conflict = {statusCode:409, message:/项目列表/}

test('未指定数据目录时移除只在当前实例有效，调用方修改读到的列表不影响记录', () => {
  const list = createProjectList()
  const id = randomUUID()
  list.setRemoved(id, true)
  list.setRemoved(id, true)
  list.removed().pop()
  assert.deepEqual(list.removed(), [id])
  assert.deepEqual(createProjectList().removed(), [])
  list.setRemoved(id, false)
  assert.deepEqual(list.removed(), [])
})

test('首次实际移除才落盘，重启后仍可分别还原，磁盘只保存项目编号', () => {
  using dir = temp()
  const file = join(dir.path, 'project-list.json')
  const a = randomUUID(), b = randomUUID()
  const list = createProjectList(dir.path)
  list.setRemoved(a, false)
  assert.equal(existsSync(file), false)
  list.setRemoved(a, true)
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')), JSON.parse(snapshot(a)))
  list.setRemoved(b, true)
  const next = createProjectList(dir.path)
  assert.deepEqual(next.removed(), [a,b])
  next.setRemoved(a, false)
  assert.deepEqual(createProjectList(dir.path).removed(), [b])
  next.setRemoved(b, false)
  assert.deepEqual(createProjectList(dir.path).removed(), [])
  assert.deepEqual(readdirSync(dir.path), ['project-list.json'])
})

test('已有配置损坏或版本未知时能启动，不覆盖原始文件，也不妨碍添加其他项目', () => {
  using dir = temp()
  const file = join(dir.path, 'project-list.json')
  const id = randomUUID()
  for (const raw of ['{', 'null', '{}', '{"version":2,"removedProjectIds":[]}', snapshot('路径'),
    JSON.stringify({version:1, removedProjectIds:[id,id]}), ' '.repeat(1024 * 1024 + 1)]) {
    writeFileSync(file,raw)
    const list = createProjectList(dir.path)
    assert.deepEqual(list.removed(), [])
    list.setRemoved(id, false)
    assert.throws(() => list.setRemoved(id,true), conflict)
    assert.deepEqual(list.removed(), [])
    assert.equal(readFileSync(file,'utf8'), raw)
  }
})

test('磁盘记录在启动后发生变化时不覆盖，内存仍保留上次成功保存的列表', () => {
  using dir = temp()
  const file = join(dir.path, 'project-list.json')
  const id = randomUUID()
  const list = createProjectList(dir.path)
  list.setRemoved(id, true)
  const changed = snapshot(randomUUID())
  writeFileSync(file,changed)
  assert.throws(() => list.setRemoved(id, false), conflict)
  assert.deepEqual(list.removed(), [id])
  assert.equal(readFileSync(file,'utf8'), changed)
})

test('临时文件提交失败时保留原记录和内存，解决写入问题后可直接重试', t => {
  using dir = temp()
  const file = join(dir.path, 'project-list.json')
  const id = randomUUID()
  const list = createProjectList(dir.path)
  list.setRemoved(id, true)
  const rename = fs.renameSync
  let blocked = true
  const hook = t.mock.method(fs, 'renameSync', (source:fs.PathLike, dest:fs.PathLike) => {
    if (dest === file && blocked) throw Object.assign(new Error('PRIVATE_PATH'),{code:'ENOSPC'})
    rename(source,dest)
  })
  syncBuiltinESMExports()
  t.after(() => {hook.mock.restore(); syncBuiltinESMExports()})
  assert.throws(() => list.setRemoved(id, false), {statusCode:409,message:/未保存/})
  assert.deepEqual(list.removed(), [id])
  assert.deepEqual(createProjectList(dir.path).removed(), [id])
  assert.deepEqual(readdirSync(dir.path), ['project-list.json'])
  blocked = false
  list.setRemoved(id, false)
  assert.deepEqual(createProjectList(dir.path).removed(), [])
})

test('不能将同名目录或链接替换为项目列表，失败时不误改内存', () => {
  using dir = temp()
  const list = createProjectList(dir.path)
  const id = randomUUID()
  mkdirSync(join(dir.path,'project-list.json'))
  assert.throws(() => list.setRemoved(id,true), conflict)
  assert.deepEqual(list.removed(), [])
  const path = join(dir.path,'data')
  mkdirSync(path)
  const source = join(dir.path,'source')
  writeFileSync(source,snapshot(id))
  linkSync(source,join(path,'project-list.json'))
  const linked = createProjectList(path)
  assert.deepEqual(linked.removed(), [])
  assert.throws(() => linked.setRemoved(id,true), conflict)
  assert.equal(readFileSync(source,'utf8'),snapshot(id))
})
