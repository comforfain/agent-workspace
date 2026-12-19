import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdir, mkdtempDisposable, readdir, realpath, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createProjectOpener, projectLocation, projectSize} from '../server/project-location.ts'

const temporary = async () => mkdtempDisposable(join(await realpath(tmpdir()), 'aw-location-'))
const signal = () => new AbortController().signal

test('区分可用目录、缺失目录和同名文件，禁止按相对路径打开或统计', async () => {
  await using temp = await temporary()
  const absent = join(temp.path, '已移动')
  const file = join(temp.path, '普通文件')
  await writeFile(file, '保留内容')
  assert.equal(await projectLocation(temp.path), 'available')
  assert.equal(await projectLocation(absent), 'missing')
  assert.equal(await projectLocation(join(absent, '子文件夹')), 'missing')
  for (const path of [file, join(file, '子文件夹'), '.', '', '项目', 'x\0y']) {
    assert.equal(await projectLocation(path), 'unavailable')
    await assert.rejects(projectSize(path, signal()), {statusCode:409})
  }
  await assert.rejects(projectSize(absent, signal()), {statusCode:409})
  assert.deepEqual(await readdir(temp.path), ['普通文件'])
})

test('仅汇总原目录普通文件的逻辑大小，包含隐藏目录、依赖、空文件和中文路径', async () => {
  await using temp = await temporary()
  assert.deepEqual(await projectSize(temp.path, signal()), {bytes:0, files:0, partial:false})
  await mkdir(join(temp.path, '.git', 'objects'), {recursive:true})
  await mkdir(join(temp.path, 'node_modules', '示例'), {recursive:true})
  await writeFile(join(temp.path, '.git', 'objects', '记录'), Buffer.alloc(21))
  await writeFile(join(temp.path, 'node_modules', '示例', '脚本.js'), '阅读')
  await writeFile(join(temp.path, '空文件'), '')
  assert.deepEqual(await projectSize(temp.path, signal()), {bytes:27, files:3, partial:false})
})

test('目录联接和循环不计入大小；根目录或上级被改成链接时拒绝访问', async () => {
  await using temp = await temporary()
  const root = join(temp.path, '项目')
  const other = join(temp.path, '外部')
  const alias = join(root, '外部链接')
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(root)
  await mkdir(join(other, '子目录'), {recursive:true})
  await writeFile(join(root, '内部.txt'), 'ok')
  await writeFile(join(other, '子目录', '外部.txt'), 'skip')
  await symlink(other, alias, kind)
  await symlink(root, join(root, '循环'), kind)
  if (process.platform !== 'win32') await symlink(join(other, '子目录', '外部.txt'), join(root, '间接文件'))
  assert.deepEqual(await projectSize(root, signal()), {bytes:2, files:1, partial:false})
  for (const path of [alias, join(alias, '子目录'), join(alias, '不存在')]) {
    assert.equal(await projectLocation(path), 'unavailable')
    await assert.rejects(projectSize(path, signal()), {statusCode:409})
  }
})

test('达到预算仅返回已统计部分，取消不会伪装成统计成功，随后可以重新统计', async () => {
  await using temp = await temporary()
  for (const name of ['A', 'B', 'C']) await writeFile(join(temp.path, name), 'ab')
  assert.deepEqual(await projectSize(temp.path, signal(), 2), {bytes:4, files:2, partial:true})
  assert.deepEqual(await projectSize(temp.path, signal(), 3), {bytes:6, files:3, partial:false})
  await assert.rejects(projectSize(temp.path, AbortSignal.abort()), {name:'AbortError'})
  const controller = new AbortController()
  const pending = projectSize(temp.path, controller.signal)
  controller.abort()
  await assert.rejects(pending, {name:'AbortError'})
  assert.deepEqual(await projectSize(temp.path, signal()), {bytes:6, files:3, partial:false})
})

type Probe = NonNullable<Parameters<typeof createProjectOpener>[0]>
const explorer = 'C:\\Windows\\explorer.exe'
function fixture() {
  const calls:Parameters<Probe['launch']>[] = []
  const child = Object.assign(new EventEmitter(), {unref:() => { unrefs++ }})
  let unrefs = 0
  const probe:Probe = {
    platform:'win32',
    environment:{SystemRoot:'C:\\Windows',USERPROFILE:'C:\\Users\\test',Path:'PRIVATE_PATH',NODE_OPTIONS:'PRIVATE_ARGS',TOKEN:'PRIVATE_TOKEN'},
    inspect:async path => ({isFile:()=>path === explorer,isSymbolicLink:()=>false}),
    canonical:async path => path.toLowerCase(),
    launch:(...args) => {
      calls.push(args)
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
  }
  return {probe,calls,unrefs:()=>unrefs}
}

test('只请求系统资源管理器打开登记的目录，路径是单一参数，不继承工作台凭据', async () => {
  await using temp = await temporary()
  const root = join(temp.path, "Tom's 书店 (2026) & 统计")
  await mkdir(root)
  const f = fixture()
  const open = createProjectOpener(f.probe)!
  assert.equal(f.calls.length, 0)
  await open(root)
  assert.equal(f.calls.length, 1)
  const [file, args, options] = f.calls[0]
  assert.equal(file, explorer)
  assert.deepEqual(args, [root])
  assert.equal(options.cwd, 'C:\\Windows')
  assert.equal(options.shell, false)
  assert.equal(options.stdio, 'ignore')
  assert.equal(options.env?.USERPROFILE, 'C:\\Users\\test')
  assert.doesNotMatch(JSON.stringify(options), /PRIVATE_/)
  assert.equal(f.unrefs(), 1)
  await assert.rejects(open(join(root, '未创建')), {statusCode:409})
  assert.equal(f.calls.length, 1)
})

test('非 Windows、异常系统目录、资源管理器位置漂移均不能启动', async () => {
  const f = fixture()
  assert.equal(typeof createProjectOpener(), process.platform === 'win32' ? 'function' : 'undefined')
  assert.equal(createProjectOpener({...f.probe,platform:'linux'}), undefined)
  for (const SystemRoot of ['.', 'D:\\项目', '\\\\网络\\Windows', 'D:\\项目\\..\\Windows']) {
    assert.equal(createProjectOpener({...f.probe,environment:{SystemRoot}}), undefined)
  }
  await using temp = await temporary()
  for (const overrides of [
    {canonical:async ()=>'D:\\其他\\explorer.exe'},
    {inspect:async ()=>({isFile:()=>true,isSymbolicLink:()=>true})},
    {inspect:async ()=>({isFile:()=>false,isSymbolicLink:()=>false})},
  ]) await assert.rejects(createProjectOpener({...f.probe,...overrides})!(temp.path), {statusCode:409})
  assert.equal(f.calls.length, 0)
})

test('资源管理器进程同步或异步启动失败，返回可操作的提示并隐藏系统错误', async () => {
  await using temp = await temporary()
  const f = fixture()
  for (const sync of [false,true]) {
    const launch = () => {
      const error = new Error('PRIVATE_FAILURE')
      if (sync) throw error
      const child = Object.assign(new EventEmitter(),{unref:() => assert.fail()})
      queueMicrotask(() => child.emit('error',error))
      return child
    }
    const open = createProjectOpener({...f.probe, launch})!
    await assert.rejects(open(temp.path), (error: Error) => {
      assert.match(error.message, /文件资源管理器/)
      assert.doesNotMatch(error.message,/PRIVATE_/)
      return true
    })
  }
})
