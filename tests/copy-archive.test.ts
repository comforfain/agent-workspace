import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import type {PathLike} from 'node:fs'
import fs, {link, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile} from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {crc32} from 'node:zlib'
import {snapshotHash, snapshotLimits, type CandidateSnapshot} from '../server/competition-diff.ts'
import {copyArchiveZip, listCopyArchives, loadCopyArchive, saveCopyArchive, validateCopyArchive} from '../server/copy-archive.ts'

const sha = (value:string | Buffer) => createHash('sha256').update(value).digest('hex')
const binding = sha('task-1 A')
const other = sha('task-1 B')
const conflict = {statusCode:409}
const temporary = async () => mkdtemp(join(await realpath(tmpdir()),'workspace-archive-'))
type File = CandidateSnapshot['files'][number]
function file(path:string, content:Buffer | null = Buffer.from('hello')):File {
  return {path,content,mode:'100644',status:content === null ? 'deleted' : 'added',hash:content && sha(content)}
}
function snapshot(files:File[],baseCommit = 'a'.repeat(40)):CandidateSnapshot {
  return {baseCommit,files,hash:snapshotHash(baseCommit,files)}
}
const sample = () => snapshot([
  file('.gitignore',Buffer.alloc(0)),
  file('old.txt',null),
  {...file('scripts/run.sh',Buffer.from('#!/bin/sh\r\n')),status:'modified',mode:'100755'},
  file('图片/小图.bin',Buffer.from([0,255,128,13,10])),
])

function unpack(zip:Buffer) {
  const entries = new Map<string,Buffer>()
  let offset = 0
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const length = zip.readUInt16LE(offset + 26)
    const start = offset + 30 + length + zip.readUInt16LE(offset + 28)
    const data = zip.subarray(start,start + zip.readUInt32LE(offset + 18))
    assert.equal(crc32(data),zip.readUInt32LE(offset + 14))
    entries.set(zip.toString('utf8',offset + 30,offset + 30 + length),data)
    offset = start + data.length
  }
  assert.equal(zip.readUInt32LE(offset),0x02014b50)
  assert.equal(zip.readUInt16LE(zip.length - 12),entries.size)
  return entries
}

test('归档保留基准、文件模式、删除项与原始字节，同时保存同一版只发布一份', async () => {
  const root = await temporary()
  assert.deepEqual(await listCopyArchives(root,binding),[])
  assert.deepEqual(await readdir(root),[])
  const original = sample()
  const saving = saveCopyArchive(root,binding,original)
  original.files[2].content!.fill(0)
  original.files[3].path = 'later'
  const [first,again] = await Promise.all([saving,saveCopyArchive(root,binding,sample())])
  assert.deepEqual(first,again)
  assert.deepEqual(first,{hash:sample().hash,createdAt:first.createdAt,bytes:16,files:4})
  assert.equal(new Date(first.createdAt).toISOString(),first.createdAt)
  assert.deepEqual(await readdir(join(root,'copy-archives',binding)),[first.hash])
  const loaded = await loadCopyArchive(root,binding,first.hash)
  assert.deepEqual(loaded,sample())
  loaded.files[2].content!.fill(0)
  const removed = snapshot([file('deleted.js',null)],'b'.repeat(64))
  const second = await saveCopyArchive(root,binding,removed)
  assert.equal(second.bytes,0)
  const sorted = [second,first].sort((a,b) => b.createdAt.localeCompare(a.createdAt) || a.hash.localeCompare(b.hash))
  assert.deepEqual(await listCopyArchives(root,binding),sorted)
  assert.deepEqual(await loadCopyArchive(root,binding,second.hash),removed)
  assert.deepEqual(await loadCopyArchive(root,binding,first.hash),sample())
  assert.deepEqual(await saveCopyArchive(root,binding,sample()),first)
})

for (const fault of ['data','manifest','verify','rename']) {
  test('归档失败只清理本次临时文件，原版本仍可读取且可重试 · ' + fault, async t => {
    const root = await temporary()
    const existing = sample()
    await saveCopyArchive(root,binding,existing)
    const dir = join(root,'copy-archives',binding)
    const prior = '11111111-1111-4111-8111-111111111111'
    await mkdir(join(dir,prior))
    await writeFile(join(dir,prior,'data'),'earlier')
    const input = snapshot([file('next.txt')])
    const write = fs.writeFile
    let count = 0
    const hook = fault === 'rename' ? t.mock.method(fs,'rename',async () => {
      throw Object.assign(new Error('模拟发布失败'),{code:'EPERM'})
    }) : t.mock.method(fs,'writeFile',async (...args:Parameters<typeof write>) => {
      if (++count !== (fault === 'manifest' ? 2 : 1)) return write(...args)
      await write(args[0],'x',args[2])
      if (fault !== 'verify') throw Object.assign(new Error('模拟部分写入'),{code:'ENOSPC'})
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(saveCopyArchive(root,binding,input),conflict)
    } finally {
      hook.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual((await readdir(dir)).sort(),[prior,existing.hash].sort())
    assert.equal(await readFile(join(dir,prior,'data'),'utf8'),'earlier')
    assert.deepEqual(await loadCopyArchive(root,binding,existing.hash),existing)
    assert.equal((await saveCopyArchive(root,binding,input)).hash,input.hash)
    assert.deepEqual(await loadCopyArchive(root,binding,input.hash),input)
  })
}

test('临时文件被替换或混入外来内容时不误删，清理异常也不覆盖发布异常', async t => {
  const root = await temporary()
  const move = fs.rename
  const fault = Object.assign(new Error('模拟发布冲突'),{statusCode:409})
  let temp = ''
  const hook = t.mock.method(fs,'rename',async (source:PathLike) => {
    temp = String(source)
    await move(join(temp,'manifest'),join(temp,'original'))
    await writeFile(join(temp,'manifest'),'替换的内容')
    await writeFile(join(temp,'other'),'其他内容')
    throw fault
  })
  syncBuiltinESMExports()
  t.after(() => {hook.mock.restore(); syncBuiltinESMExports()})
  await assert.rejects(saveCopyArchive(root,binding,sample()),error => error === fault)
  assert.deepEqual((await readdir(temp)).sort(),['manifest','original','other'])
  assert.equal(await readFile(join(temp,'manifest'),'utf8'),'替换的内容')
  assert.equal(await readFile(join(temp,'other'),'utf8'),'其他内容')
})

test('临时目录被链接替换后不沿原路径清理，保留链接目标里的同名文件', async t => {
  const root = await temporary()
  const moved = join(root,'moved')
  const move = fs.rename
  const hook = t.mock.method(fs,'rename',async (source:PathLike) => {
    await move(source,moved)
    await symlink(moved,source,process.platform === 'win32' ? 'junction' : 'dir')
    throw new Error('模拟临时目录被替换')
  })
  syncBuiltinESMExports()
  t.after(() => {hook.mock.restore(); syncBuiltinESMExports()})
  await assert.rejects(saveCopyArchive(root,binding,sample()),conflict)
  assert.deepEqual((await readdir(moved)).sort(),['data','manifest'])
})

test('发布成功后才收到异常时，保留已发布版本和原位置新建的空目录', async t => {
  const root = await temporary()
  const move = fs.rename
  let temp = ''
  const hook = t.mock.method(fs,'rename',async (source:PathLike,target:PathLike) => {
    temp = String(source)
    await move(source,target)
    await mkdir(source)
    throw new Error('模拟发布回执丢失')
  })
  syncBuiltinESMExports()
  t.after(() => {hook.mock.restore(); syncBuiltinESMExports()})
  const input = sample()
  await assert.rejects(saveCopyArchive(root,binding,input),conflict)
  assert.deepEqual(await readdir(temp),[])
  assert.deepEqual(await loadCopyArchive(root,binding,input.hash),input)
})

test('ZIP 完整导出二进制和空文件，删除项仅列入说明和清单', () => {
  const input = sample()
  const zip = copyArchiveZip(input)
  assert.deepEqual(copyArchiveZip(input),zip)
  const entries = unpack(zip)
  assert.equal(entries.size,6)
  assert.equal(entries.get('deleted.txt')?.toString(),'old.txt')
  assert.ok(entries.get('README.txt')?.includes(input.baseCommit))
  const metadata = JSON.parse(entries.get('manifest.json')!.toString())
  assert.deepEqual(metadata,{hash:input.hash,baseCommit:input.baseCommit,
    files:input.files.map(({content,...entry}) => ({...entry,size:content?.length ?? 0}))})
  for (const item of input.files) assert.deepEqual(entries.get('files/' + item.path),item.content ?? undefined)
})

test('跨副本原样复制的归档无法回读，无效标识不得作为路径', async () => {
  const root = await temporary()
  const input = sample()
  for (const id of ['','../outside',binding + '\n',binding.toUpperCase(),binding.slice(1),binding + '/data']) {
    await assert.rejects(saveCopyArchive(root,id,input),{statusCode:400})
    await assert.rejects(listCopyArchives(root,id),{statusCode:400})
    await assert.rejects(loadCopyArchive(root,binding,id),{statusCode:400})
  }
  assert.deepEqual(await readdir(root),[])
  await saveCopyArchive(root,binding,input)
  assert.deepEqual(await listCopyArchives(root,other),[])
  await assert.rejects(loadCopyArchive(root,other,input.hash),{statusCode:404})
  const source = join(root,'copy-archives',binding,input.hash)
  const wrong = join(root,'copy-archives',other,input.hash)
  await mkdir(wrong,{recursive:true})
  for (const name of ['manifest','data']) await writeFile(join(wrong,name),await readFile(join(source,name)))
  await assert.rejects(listCopyArchives(root,other),conflict)
  await assert.rejects(loadCopyArchive(root,other,input.hash),conflict)
  await assert.rejects(saveCopyArchive(root,other,input),conflict)
  assert.deepEqual(await loadCopyArchive(root,binding,input.hash),input)
})

test('损坏文件、清单和硬链接均不能回读或被重复保存覆盖', async () => {
  const root = await temporary()
  for (const name of ['data','manifest']) {
    for (const damage of ['changed','linked','empty']) {
      const input = snapshot([file(name + '-' + damage)])
      await saveCopyArchive(root,binding,input)
      const path = join(root,'copy-archives',binding,input.hash,name)
      const bytes = await readFile(path)
      if (damage === 'linked') await link(path,join(root,input.hash))
      if (damage === 'changed') {
        bytes[0] ^= 1
        await writeFile(path,bytes)
      }
      if (damage === 'empty') await writeFile(path,'')
      await assert.rejects(loadCopyArchive(root,binding,input.hash),conflict)
      await assert.rejects(saveCopyArchive(root,binding,input),conflict)
      assert.deepEqual(await readFile(path),damage === 'empty' ? Buffer.alloc(0) : bytes)
    }
  }
})

test('不穿过数据目录、归档根目录、副本目录或版本目录的符号链接及 Windows 联接', async () => {
  const input = sample()
  for (let level = 0; level < 4; level++) {
    const root = await temporary()
    const outside = await temporary()
    const dataDir = join(root,'data')
    const parts = [dataDir,'copy-archives',binding,input.hash]
    if (level) await mkdir(join(...parts.slice(0,level)),{recursive:true})
    await symlink(outside,join(...parts.slice(0,level+1)),process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(saveCopyArchive(dataDir,binding,input),conflict)
    await assert.rejects(listCopyArchives(dataDir,binding),conflict)
    await assert.rejects(loadCopyArchive(dataDir,binding,input.hash),conflict)
    assert.deepEqual(await readdir(outside),[])
  }
})

test('数据目录缺失且父目录已被重定向时，保存不会在链接目标中创建任何子目录', async () => {
  const root = await temporary()
  const outside = await temporary()
  const alias = join(root,'alias')
  await symlink(outside,alias,process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(saveCopyArchive(join(alias,'data'),binding,sample()),conflict)
  assert.deepEqual(await readdir(outside),[])
})

test('新增、删除和二进制文件都检查敏感项，错误信息不带可疑内容', async () => {
  const root = await temporary()
  const secret = 'ghp_' + '0123456789'.repeat(3)
  for (const entry of [file('.env'),file('keys/key.pem',null),file('nested/.aws/config'),file('.workspace-data/notes'),
    file('config.json',Buffer.from('{"password":"password123"}')),file(secret + '.txt'),file('image.bin',Buffer.from('\0' + secret))]) {
    const input = snapshot([entry])
    assert.throws(() => validateCopyArchive(input),/私密/)
    assert.throws(() => copyArchiveZip(input),/私密/)
    await assert.rejects(saveCopyArchive(root,binding,input),(error:Error) =>
      error.message.includes('私密') && !error.message.includes(secret) && !error.message.includes(entry.path))
  }
  assert.deepEqual(await readdir(root),[])
})

test('拒绝危险路径、目录冲突、模式异常、摘要错误及不一致的删除项', () => {
  const normal = sample()
  for (const path of ['','../outside','a/b/../../c','/x','a\\b','D:/dir','x:stream','.git/hooks','git~1/refs',
    'foo//bar','foo/./bar','src/aux.js','nul .js','a.','a /b','a\nb','a\u0000b','x\ud800','a／b','PROGRA~1/ok','长'.repeat(86)]) {
    assert.throws(() => validateCopyArchive(snapshot([file(path)])),conflict,path)
  }
  for (const [a,b] of [['A','a'],['A','a/b'],['e\u0301','é'],['a','ａ'],['b','a'],['x','x']]) {
    assert.throws(() => validateCopyArchive(snapshot([file(a),file(b,null)])),conflict)
  }
  for (const input of [snapshot([]),snapshot([file('ok')],'x'.repeat(40)),{...normal,hash:sha('wrong')},
    snapshot([{...file('file'),hash:sha('other')}]),snapshot([{...file('x'),content:null}]),
    snapshot([{...file('x'),mode:'120000' as File['mode']}]),snapshot([{...file('x'),status:'deleted'}]),
    snapshot([{...file('x',null),hash:sha('other')}]),snapshot([{...file('x'),status:'renamed' as File['status']}])]) {
    assert.throws(() => validateCopyArchive(input),conflict)
    assert.throws(() => copyArchiveZip(input),conflict)
  }
})

test('100 文件及 4/16 MiB 限制，达到内容上限时仍能导出说明和清单', () => {
  const longest = 'a/'.repeat(511) + 'bb'
  assert.ok(unpack(copyArchiveZip(snapshot([file(longest)]))).has('files/' + longest))
  assert.throws(() => validateCopyArchive(snapshot([file(longest + 'c')])),conflict)
  const files = Array.from({length:101},(_,index) => file(String(1000 + index)))
  validateCopyArchive(snapshot(files.slice(0,100)))
  assert.throws(() => validateCopyArchive(snapshot(files)),conflict)
  assert.throws(() => validateCopyArchive(snapshot([file('large',Buffer.alloc(snapshotLimits.fileBytes + 1))])),conflict)
  const block = file('a',Buffer.alloc(snapshotLimits.fileBytes))
  const full = ['a','b','c','d'].map(path => ({...block,path}))
  assert.throws(() => validateCopyArchive(snapshot([...full,file('e')])),conflict)
  const zip = copyArchiveZip(snapshot(full))
  assert.ok(zip.length > snapshotLimits.totalBytes)
  assert.equal(unpack(zip).size,7)
})
