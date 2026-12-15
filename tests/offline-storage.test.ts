import assert from 'node:assert/strict'
import test from 'node:test'
import { maxBackupBytes, maxProgressBytes, progressStorage, validProgress } from '../web/offline-storage.ts'

const scope = 'a'.repeat(64)
const other = 'b'.repeat(64)
const path = '/我的页面/index.html'
const progress = '[null, [], {"列表":[false,0,"中文",{}]}]'

function memory() {
  const records = new Map<string, string>()
  const storage = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem(key: string, value: string) { records.set(key, value) },
    removeItem(key: string) { records.delete(key) },
  }
  const page = (id = scope, file = path) => progressStorage(id, file, () => storage)
  return {records, storage, page}
}

test('只接受 1 至 128 个根状态，限制嵌套和危险属性，保留嵌套空值', () => {
  assert.ok(validProgress(progress))
  assert.ok(validProgress(JSON.stringify(Array(128).fill(0))))
  assert.ok(validProgress(JSON.stringify([Array(300).fill(null)])))
  for (const bad of [null, undefined, [], [1], 8, '', '[]', 'null', '{}', 'true', '[1,]',
    JSON.stringify(Array(129).fill(0)), '[{"n":1e999}]', '[[-1e999]]',
    '[{"a":[{"__proto__":{}}]}]', '[{"constructor":1}]', '[{"prototype":0}]',
    '['.repeat(10000) + ']'.repeat(10000)]) {
    assert.equal(validProgress(bad), false)
  }
})

test('按 UTF-8 字节计量，最大进度经备份转义后仍可原样导入', () => {
  const page = memory().page()
  const largest = JSON.stringify(['页'.repeat((maxProgressBytes - 5) / 3) + 'a'])
  assert.equal(Buffer.byteLength(largest), maxProgressBytes)
  assert.ok(validProgress(largest))
  assert.equal(validProgress(largest + ' '), false)
  const slashes = JSON.stringify(['\\'.repeat((maxProgressBytes - 4) / 2)])
  assert.equal(Buffer.byteLength(slashes), maxProgressBytes)
  const backup = page.backup(slashes)
  assert.ok(Buffer.byteLength(backup) <= maxBackupBytes)
  assert.equal(page.parseBackup(backup), slashes)
  assert.equal(page.parseBackup(backup.padEnd(maxBackupBytes + 1)), undefined)
})

test('同一页面可恢复，路径或版本不同则独立，清除只影响当前记录', () => {
  const {page, records} = memory()
  records.set('other-app', '保留')
  const first = page()
  assert.deepEqual(first.read(), {status: 'empty'})
  assert.equal(first.write(progress), 'saved')
  assert.deepEqual(page().read(), {status: 'saved', progress})
  const moved = page(scope, '/副本/index.html')
  const changed = page(other)
  assert.deepEqual(moved.read(), {status: 'empty'})
  assert.deepEqual(changed.read(), {status: 'empty'})
  assert.equal(moved.write('[1]'), 'saved')
  assert.equal(changed.write('[2]'), 'saved')
  assert.equal(first.clear(), 'empty')
  assert.deepEqual(page().read(), {status: 'empty'})
  assert.deepEqual(moved.read(), {status: 'saved', progress: '[1]'})
  assert.deepEqual(changed.read(), {status: 'saved', progress: '[2]'})
  assert.equal(records.get('other-app'), '保留')
  assert.equal(records.size, 3)
})

test('多标签页新增、修改或清空进度后，过期页面须重新读取才可写入', () => {
  const {page} = memory()
  const a = page(), b = page()
  a.read()
  b.read()
  assert.equal(a.write('[1]'), 'saved')
  assert.equal(b.write('[2]'), 'conflict')
  assert.equal(b.clear(), 'conflict')
  assert.deepEqual(b.read(), {status: 'saved', progress: '[1]'})
  assert.equal(a.write('[3]'), 'saved')
  assert.equal(b.write('[4]'), 'conflict')
  assert.equal(b.write('[5]'), 'conflict')
  assert.deepEqual(b.read(), {status: 'saved', progress: '[3]'})
  assert.equal(a.clear(), 'empty')
  assert.equal(b.write('[6]'), 'conflict')
  assert.deepEqual(b.read(), {status: 'empty'})
  assert.equal(b.write('[7]'), 'saved')
})

test('坏记录不会被自动覆盖，明确清除前再次确认原文未改变', () => {
  const {page, records} = memory()
  const current = page()
  current.write('[1]')
  const [key] = records.keys()
  records.set(key, '损坏')
  assert.equal(current.write('[2]'), 'conflict')
  assert.deepEqual(current.read(), {status: 'invalid'})
  assert.equal(current.write('[2]'), 'invalid')
  assert.equal(records.get(key), '损坏')
  records.set(key, '另一条坏记录')
  assert.equal(current.clear(), 'conflict')
  assert.deepEqual(current.read(), {status: 'invalid'})
  assert.equal(current.clear(), 'empty')
  assert.equal(current.write('[2]'), 'saved')
  assert.equal(current.write('[]'), 'invalid')
  assert.equal(records.get(key), '[2]')
})

test('禁用存储或读取失败时仍可导入导出，写入和清除失败不会推进已保存值', () => {
  const {storage, page} = memory()
  function denied(): never { throw Error('拒绝访问或配额已满') }
  for (const getStorage of [denied, () => ({...storage, getItem: denied})]) {
    const blocked = progressStorage(scope, path, getStorage)
    assert.deepEqual(blocked.read(), {status: 'blocked'})
    assert.equal(blocked.write(progress), 'blocked')
    assert.equal(blocked.clear(), 'blocked')
    assert.equal(blocked.parseBackup(blocked.backup(progress)), progress)
  }
  const current = page()
  current.write('[1]')
  const original = {...storage}
  storage.setItem = storage.removeItem = denied
  assert.equal(current.write('[2]'), 'blocked')
  assert.equal(current.clear(), 'blocked')
  assert.deepEqual(page().read(), {status: 'saved', progress: '[1]'})
  Object.assign(storage, original)
  assert.equal(current.write('[3]'), 'saved')
  assert.equal(current.clear(), 'empty')
})

test('备份与路径无关，仅接受同一版本的完整格式，解析操作不改存储', () => {
  const {page, records} = memory()
  const first = page()
  const backup = first.backup(progress)
  assert.ok(!backup.includes(path))
  assert.equal(page(scope, '/另存为.html').parseBackup(backup), progress)
  assert.equal(page(other).parseBackup(backup), undefined)
  const contents = JSON.parse(backup)
  for (const data of [null, [], {}, {...contents, format: 'v2'}, {...contents, path},
    {...contents, progress: '[]'}, {...contents, progress: [1]}, {...contents, scope: undefined}]) {
    assert.equal(first.parseBackup(JSON.stringify(data)), undefined)
  }
  assert.equal(first.parseBackup('{'), undefined)
  assert.throws(() => first.backup('[]'), TypeError)
  assert.throws(() => page('无效'), TypeError)
  assert.equal(records.size, 0)
})
