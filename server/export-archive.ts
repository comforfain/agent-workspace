import { crc32 } from 'node:zlib'
import { previewPath } from '../shared/preview.ts'
import { httpError } from './http-input.ts'

const maxFiles = 128
const maxBytes = 16 * 1024 * 1024

function archiveKey(path: string) {
  if (typeof path !== 'string' || !path.isWellFormed() || path.includes('\ufffd') || previewPath('', path) !== path) {
    throw httpError(409, '网页导出包含不安全的文件路径。')
  }
  // 解压时不同平台可能合并大小写和 Unicode 等价名。设备名带空格再接扩展名也要拒绝。
  const key = path.normalize('NFKC').toUpperCase().replace(/ +\./g, '.')
  if (previewPath('', key) !== key || key.split('/').length !== path.split('/').length ||
    path.split('/').some(part => Buffer.byteLength(part) > 255 || /^git~\d+$/i.test(part))) {
    throw httpError(409, '网页导出包含不安全的文件路径。')
  }
  return key
}

export function exportArchive(files: readonly {path: string; content: string}[]): Buffer {
  if (!files.length || files.length > maxFiles) throw httpError(409, '网页导出需要 1 至 128 个文件。')
  const paths = new Set<string>()
  let size = 0
  for (const {path, content} of files) {
    const key = archiveKey(path)
    if (paths.has(key)) throw httpError(409, '网页导出包含冲突的文件名。')
    paths.add(key)
    if (typeof content !== 'string' || !content.isWellFormed()) throw httpError(409, '网页导出包含无效文本。')
    size += Buffer.byteLength(content)
    if (size > maxBytes) throw httpError(409, '网页导出内容不能超过 16 MiB。')
  }
  for (const path of paths) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      if (paths.has(path.slice(0, i))) throw httpError(409, '网页导出的文件与目录路径冲突。')
    }
  }

  // 小型文本包使用 ZIP Store。固定 DOS 日期为 1980-01-01，使同一份快照的导出字节稳定。
  const body: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  let directorySize = 0
  for (const {path, content} of files) {
    const name = Buffer.from(path)
    const data = Buffer.from(content)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6) // 文件名使用 UTF-8
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    body.push(local, name, data)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    local.copy(entry, 6, 4, 30) // 版本、标志、日期、校验值、大小和名称长度与本地头一致
    entry.writeUInt32LE(offset, 42)
    directory.push(entry, name)
    offset += local.length + name.length + data.length
    directorySize += entry.length + name.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directorySize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...body, ...directory, end])
}
