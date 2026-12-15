import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32 } from 'node:zlib'
import { exportArchive } from '../server/export-archive.ts'

// 和解压程序一样从末尾找到中央目录，再按偏移逐项回读本地文件头和内容。
function unpack(zip: Buffer) {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50)
  assert.equal(zip.readUInt32LE(end + 4), 0)
  assert.equal(zip.readUInt16LE(end + 20), 0)
  const count = zip.readUInt16LE(end + 10)
  assert.equal(zip.readUInt16LE(end + 8), count)
  const directory = zip.readUInt32LE(end + 16)
  assert.equal(directory + zip.readUInt32LE(end + 12), end)
  const files = []
  let cursor = directory
  let nextFile = 0
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50)
    assert.equal(zip.readUInt16LE(cursor + 8), 0x800)
    assert.equal(zip.readUInt16LE(cursor + 10), 0)
    const checksum = zip.readUInt32LE(cursor + 16)
    const size = zip.readUInt32LE(cursor + 20)
    assert.equal(zip.readUInt32LE(cursor + 24), size)
    const length = zip.readUInt16LE(cursor + 28)
    const name = zip.subarray(cursor + 46, cursor + 46 + length)
    const offset = zip.readUInt32LE(cursor + 42)
    assert.equal(offset, nextFile)
    assert.equal(zip.readUInt32LE(offset), 0x04034b50)
    assert.deepEqual(zip.subarray(offset + 4, offset + 28), zip.subarray(cursor + 6, cursor + 30))
    assert.deepEqual(zip.subarray(offset + 30, offset + 30 + length), name)
    const start = offset + 30 + length + zip.readUInt16LE(offset + 28)
    nextFile = start + size
    const content = zip.subarray(start, nextFile)
    assert.equal(crc32(content), checksum)
    files.push({path: name.toString(), content: content.toString()})
    cursor += 46 + length + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32)
  }
  assert.equal(nextFile, directory)
  assert.equal(cursor, end)
  return files
}

test('网页 ZIP 可由中央目录解包，保留 UTF-8 文件名、空文件、换行和输入顺序', () => {
  const files = [
    {path: 'index.html', content: '<h1>静态网页 🌐</h1>\r\n'},
    {path: 'src/样式/主题.css', content: 'body { color: red; }\n'},
    {path: 'src/样式/空白.css', content: ''},
    {path: 'licenses/React LICENSE.txt', content: '123456789'},
  ]
  const zip = exportArchive(files)
  assert.deepEqual(unpack(zip), files)
  assert.deepEqual(exportArchive(files), zip)
})

const file = (path: string) => ({path, content: ''})

test('跨平台拒绝路径穿越、隐含目录、非法字节、Windows 设备和数据流', () => {
  for (const path of [
    '', '/', '/index.html', 'D:/app.html', 'a\\b', 'a//b', 'a/', 'a/./b', '../x', 'a/../x', '%2e%2e/x',
    '.git/config', 'src/.env', 'a\0b', 'a\nb', 'a\ud800b', 'a\ufffdb', 'a:b', 'a<', 'a.', 'a /b',
    'con', 'dir/CON .txt', 'NUL.js', 'dir/pRn/index.html', 'aux', 'conin$', 'ConOut$.txt', 'COM9.js',
    'com¹', 'lpt².css', 'LPT1/readme', '长'.repeat(86), 'a'.repeat(1025),
  ]) assert.throws(() => exportArchive([file(path)]), {statusCode: 409}, JSON.stringify(path))
})

test('拒绝重复路径、大小写与 Unicode 别名，以及双向文件目录冲突', () => {
  for (const [first, second] of [
    ['a', 'a'], ['src/A.ts', 'SRC/a.ts'], ['src/e\u0301', 'src/é'], ['Src', 'src/a.js'], ['a/b/c', 'A/b'],
  ]) assert.throws(() => exportArchive([file(first), file(second)]), /冲突/)
})

test('拒绝空包、文件过多、无效文本和合计 UTF-8 字节超限', () => {
  assert.throws(() => exportArchive([]), /文件/)
  assert.throws(() => exportArchive(Array.from({length: 129}, (_, i) => file(String(i)))), /文件/)
  assert.throws(() => exportArchive([{path: 'index.html', content: '\udfff'}]), /文本/)
  const data = '字'.repeat(3 * 1024 * 1024)
  assert.throws(() => exportArchive([{path: 'a', content: data}, {path: 'b', content: data}]), /16 MiB/)
})
