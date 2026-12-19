import {createHash, randomUUID} from 'node:crypto'
import type {BigIntStats} from 'node:fs'
import {lstat, mkdir, open, opendir, realpath, rename, rmdir, unlink, writeFile} from 'node:fs/promises'
import {dirname, isAbsolute, join, relative} from 'node:path'
import type {ArchiveInfo} from '../shared/project-copies.ts'
import {diskFile, readRegular, snapshotHash, snapshotLimits, type CandidateSnapshot} from './competition-diff.ts'
import {checkArchivePaths, exportBinaryArchive} from './export-archive.ts'
import {httpError} from './http-input.ts'
import {excludeProjectPath, sensitiveContents} from './project-scope.ts'

export type {ArchiveInfo}
type Entry = Omit<CandidateSnapshot['files'][number], 'content'> & {size:number}
type Manifest = {hash:string; baseCommit:string; files:Entry[]}
const maxVersions = 128
const maxManifest = 512 * 1024
const digest = (value:string | Buffer) => createHash('sha256').update(value).digest('hex')
const validId = (value:unknown):value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const invalid = () => httpError(409, '副本归档不完整或校验未通过，请核对本机归档。')
const sensitive = () => httpError(409, '改动可能含有私密信息或不适合归档的文件，请先核对副本。')
const missing = () => httpError(404, '未找到这份副本的归档版本。')
const zipPath = (name:string) => 'files/' + name

function checkManifest({hash,baseCommit,files}:Manifest) {
  if (!validId(hash) || typeof baseCommit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit) ||
    !Array.isArray(files) || !files.length || files.length > snapshotLimits.files) throw invalid()
  let bytes = 0
  for (const [i,file] of files.entries()) {
    if (typeof file?.path !== 'string' || file.path.length > 1024 || (i && files[i-1].path >= file.path) ||
      (file.mode !== '100644' && file.mode !== '100755') || !Number.isSafeInteger(file.size) || file.size < 0 ||
      file.size > snapshotLimits.fileBytes || bytes + file.size > snapshotLimits.totalBytes) throw invalid()
    bytes += file.size
    if (file.status === 'deleted') {
      if (file.hash !== null || file.size !== 0) throw invalid()
    } else if ((file.status !== 'added' && file.status !== 'modified') || !validId(file.hash)) throw invalid()
    const normalized = file.path.normalize('NFKC')
    if (excludeProjectPath(file.path) || excludeProjectPath(normalized) || sensitiveContents(Buffer.from(normalized))) throw sensitive()
  }
  // 删除项也可能用于还原，必须与其他路径一起检查别名和文件/目录冲突。
  checkArchivePaths(files)
  if (snapshotHash(baseCommit,files.map(file => ({...file,content:null}))) !== hash) throw invalid()
  return bytes
}

function describe(snapshot:CandidateSnapshot):Manifest {
  if (!Array.isArray(snapshot?.files) || snapshot.files.length > snapshotLimits.files) throw invalid()
  if (!snapshot.files.length) throw httpError(409, '副本没有可归档的改动。')
  const files = snapshot.files.map(file => {
    if (!file || (file.status === 'deleted' ? file.content !== null : !Buffer.isBuffer(file.content))) throw invalid()
    const {path,status,mode,hash,content} = file
    return {path,status,mode,hash,size:content?.length ?? 0}
  })
  const manifest = {hash:snapshot.hash,baseCommit:snapshot.baseCommit,files}
  checkManifest(manifest)
  for (const {hash,content} of snapshot.files) {
    if (content === null) continue
    if (digest(content) !== hash) throw invalid()
    if (sensitiveContents(content)) throw sensitive()
  }
  return manifest
}

export function validateCopyArchive(snapshot:CandidateSnapshot):void {
  describe(snapshot)
}

export function copyArchiveZip(snapshot:CandidateSnapshot):Buffer {
  const manifest = describe(snapshot)
  const deleted = manifest.files.filter(file => file.status === 'deleted').map(file => file.path)
  const readme = [
    '这是任务副本相对以下 Git 提交的改动，未改动的项目文件不在包内。',
    manifest.baseCommit,
    'files/ 保留新增和修改后的文件。deleted.txt 只记录已删除的相对路径，解压不会自动删除文件。',
    'manifest.json 记录每项改动、文件模式、大小和 SHA-256 摘要。请在独立目录中核对后再应用。',
  ]
  return exportBinaryArchive([
    {path:'README.txt',content:Buffer.from(readme.join('\n'))},
    {path:'manifest.json',content:Buffer.from(JSON.stringify(manifest,null,2))},
    {path:'deleted.txt',content:Buffer.from(deleted.join('\n'))},
    ...snapshot.files.flatMap(file => file.content === null ? [] : [{path:zipPath(file.path),content:file.content}]),
  ])
}

// 本机归档的路径只来自服务端标识和固定名称。副本内的相对路径仅写入清单。
async function directory(path:string, create = false):Promise<BigIntStats | undefined> {
  if (!isAbsolute(path)) throw invalid()
  const stat = await lstat(path,{bigint:true}).catch((error:NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) {
    if (!create) return
    if (!await directory(dirname(path))) throw invalid()
    await mkdir(path,{mode:0o700}).catch((error:NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    return directory(path)
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(path,await realpath(path))) throw invalid()
  return stat
}

async function location(dataDir:string, binding:string, create = false) {
  if (!validId(binding)) throw httpError(400, '副本归档标识无效。')
  const root = join(dataDir,'copy-archives')
  const path = join(root,binding)
  if (await directory(dataDir,create) && await directory(root,create) && await directory(path,create)) return path
}

function encoded(binding:string, createdAt:string, manifest:Manifest) {
  const json = JSON.stringify({version:1,binding,createdAt,manifest})
  return Buffer.from(digest(json) + '\n' + json)
}

async function version(path:string, binding:string, hash:string) {
  if (!await directory(path)) throw missing()
  const header = await diskFile(path,'manifest')
  const payload = await diskFile(path,'data')
  if (header?.kind !== 'regular' || payload?.kind !== 'regular') throw invalid()
  const raw = await readRegular(header,maxManifest)
  if (!raw) throw invalid()
  const {createdAt,manifest}:{createdAt:string;manifest:Manifest} = JSON.parse(raw.subarray(65).toString())
  if (typeof createdAt !== 'string' || new Date(createdAt).toISOString() !== createdAt || manifest?.hash !== hash ||
    Object.keys(manifest).length !== 3 || !encoded(binding,createdAt,manifest).equals(raw)) throw invalid()
  const bytes = checkManifest(manifest)
  if (payload.size !== bytes || manifest.files.some(file => Object.keys(file).length !== 5)) throw invalid()
  const info:ArchiveInfo = {hash,createdAt,files:manifest.files.length,bytes}
  // 列表只读有界的清单。取回文件或重复保存时，再逐个校验对应的实际字节。
  const read = async ():Promise<CandidateSnapshot> => {
    const data = await readRegular(payload,bytes)
    if (!data || data.length !== bytes) throw invalid()
    let offset = 0
    const files = manifest.files.map(({path,status,mode,hash,size}) => {
      const content = status === 'deleted' ? null : data.subarray(offset,offset + size)
      offset += size
      return {path,status,mode,hash,content}
    })
    const snapshot = {baseCommit:manifest.baseCommit,hash,files}
    validateCopyArchive(snapshot)
    return snapshot
  }
  return {info,read}
}

async function hashes(root:string) {
  const result:string[] = []
  let scanned = 0
  for await (const item of await opendir(root)) {
    if (++scanned > maxVersions * 2) throw invalid()
    if (!validId(item.name)) continue // 未完成的临时目录不可见。
    if (!item.isDirectory() || result.length >= maxVersions) throw invalid()
    result.push(item.name)
  }
  return result
}

function safeError(error:unknown):never {
  if (error instanceof Error && 'statusCode' in error) throw error
  throw invalid()
}

export async function listCopyArchives(dataDir:string, binding:string):Promise<ArchiveInfo[]> {
  try {
    const root = await location(dataDir,binding)
    if (!root) return []
    const records:ArchiveInfo[] = []
    for (const hash of await hashes(root)) records.push((await version(join(root,hash),binding,hash)).info)
    return records.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || a.hash.localeCompare(b.hash))
  } catch (error) { safeError(error) }
}

export async function loadCopyArchive(dataDir:string, binding:string, hash:string):Promise<CandidateSnapshot> {
  if (!validId(hash)) throw httpError(400, '副本归档版本无效。')
  try {
    const root = await location(dataDir,binding)
    if (!root) throw missing()
    return await (await version(join(root,hash),binding,hash)).read()
  } catch (error) { safeError(error) }
}

type Identity = Pick<BigIntStats,'dev'|'ino'>
function sameEntry(before:Identity, current?:Identity) {
  return !!before.ino && current?.dev === before.dev && current.ino === before.ino
}

// 只清理本次独占创建且身份未变的普通文件。目录有其他内容时，rmdir 会安全失败。
async function discardTemporary(temp:string, owner:Identity, files:Map<string,Identity>) {
  for (const [name,created] of files) {
    if (!sameEntry(owner,await directory(temp))) return
    try {
      const file = await diskFile(temp,name)
      if (file?.kind === 'regular' && sameEntry(created,file)) await unlink(file.absolute)
    } catch { /* 单个文件无法清理时，仍可核对另一个文件。 */ }
  }
  if (sameEntry(owner,await directory(temp))) await rmdir(temp)
}

async function save(root:string,binding:string,manifest:Manifest,data:Buffer) {
  const {hash} = manifest
  const target = join(root,hash)
  if (!await directory(root)) throw invalid()
  if (await directory(target)) {
    const existing = await version(target,binding,hash)
    await existing.read()
    return existing.info
  }
  if ((await hashes(root)).length >= maxVersions) throw httpError(409, '这份副本已保存 128 个归档版本，无法继续添加。')
  const createdAt = new Date().toISOString()
  const temp = join(root,randomUUID())
  await mkdir(temp,{mode:0o700})
  const owner = await directory(temp)
  if (!owner) throw invalid()
  const files = new Map<string,Identity>()
  try {
    for (const [name,bytes] of [['data',data],['manifest',encoded(binding,createdAt,manifest)]] as const) {
      if (!sameEntry(owner,await directory(temp))) throw invalid()
      const handle = await open(join(temp,name),'wx',0o600)
      try {
        // 先记录文件身份，即使只写了一部分就磁盘满，也能识别本次文件。
        files.set(name,await handle.stat({bigint:true}))
        await writeFile(handle,bytes)
        await handle.sync()
      } catch (error) {
        await handle.close().catch(() => {})
        throw error
      }
      await handle.close()
    }
    const saved = await version(temp,binding,hash)
    await saved.read()
    if (!sameEntry(owner,await directory(temp)) || await directory(target)) throw invalid()
    await rename(temp,target)
    return saved.info
  } catch (error) {
    await discardTemporary(temp,owner,files).catch(() => {}) // 不覆盖原始错误。
    throw error
  }
}

// 一个工作台实例独占数据目录，按副本串行发布，避免双击造成重复归档或突破数量上限。
const pending = new Map<string,Promise<ArchiveInfo>>()
export async function saveCopyArchive(dataDir:string, binding:string, snapshot:CandidateSnapshot):Promise<ArchiveInfo> {
  const manifest = describe(snapshot)
  const data = Buffer.concat(snapshot.files.flatMap(file => file.content === null ? [] : [file.content]))
  try {
    const root = await location(dataDir,binding,true)
    if (!root) throw invalid()
    const previous = pending.get(root)
    const current = (async () => {
      if (previous) await previous.catch(() => {})
      return save(root,binding,manifest,data)
    })()
    pending.set(root,current)
    try { return await current }
    finally { if (pending.get(root) === current) pending.delete(root) }
  } catch (error) { safeError(error) }
}
