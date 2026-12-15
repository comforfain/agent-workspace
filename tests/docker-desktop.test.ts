import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {constants} from 'node:fs'
import {test} from 'node:test'
import {canStartDesktop,startDesktop} from '../server/docker-desktop.ts'

type Probe = NonNullable<Parameters<typeof canStartDesktop>[0]>
const directory = 'C:\\Program Files\\Docker\\Docker'
const executable = directory + '\\Docker Desktop.exe'
const chain = ['C:\\','C:\\Program Files','C:\\Program Files\\Docker',directory,executable]
const blocked = {message:'暂时不能自动打开 Docker Desktop。请手动打开后再点「重新检查」。'}
function fixture() {
  const inspected:string[] = []
  const resolved:string[] = []
  const checked:[string,number][] = []
  const launches:Parameters<Probe['launch']>[] = []
  let detached = 0
  const child = Object.assign(new EventEmitter(),{unref:() => {detached++}})
  const probe:Probe = {
    platform:'win32',
    environment:{
      SystemRoot:'C:\\Windows',LocalAppData:'C:\\Users\\test\\AppData\\Local',
      Path:'PRIVATE_PATH',ProgramFiles:'PRIVATE_ROOT',DOCKER_HOST:'PRIVATE_HOST',DOCKER_CONTEXT:'PRIVATE_CONTEXT',
      NODE_OPTIONS:'PRIVATE_ARGS',ELECTRON_RUN_AS_NODE:'PRIVATE_MODE',API_KEY:'PRIVATE_KEY',
    },
    inspect:async path => {
      inspected.push(path)
      return {isFile:()=>path===executable,isDirectory:()=>path!==executable,isSymbolicLink:()=>false,size:1234,nlink:1}
    },
    canonical:async path => {resolved.push(path);return path.toLowerCase()},
    checkAccess:async (path,mode) => {checked.push([path,mode])},
    launch:(...args) => {
      launches.push(args)
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
  }
  return {probe,inspected,resolved,checked,launches,unrefs:()=>detached}
}

test('仅预检不启动，确认时再次逐层核对，空参数、固定目录和白名单环境启动后释放进程引用', async () => {
  const f = fixture()
  assert.equal(await canStartDesktop(f.probe),true)
  assert.deepEqual(f.inspected,chain)
  assert.deepEqual(f.resolved,chain)
  assert.deepEqual(f.checked,[[executable,constants.R_OK | constants.X_OK]])
  assert.equal(f.launches.length,0)
  const controller = new AbortController()
  await startDesktop(controller.signal,f.probe)
  controller.abort()
  assert.deepEqual(f.inspected,[...chain,...chain])
  assert.equal(f.launches.length,1)
  const [path,args,options] = f.launches[0]
  assert.equal(path,executable)
  assert.deepEqual(args,[])
  assert.equal(options.cwd,directory)
  assert.equal(options.stdio,'ignore')
  assert.equal(options.shell,false)
  assert.equal(options.signal,undefined)
  assert.equal(options.detached,true)
  assert.equal(options.windowsHide,true)
  assert.equal(options.env?.LocalAppData,f.probe.environment.LocalAppData)
  assert.doesNotMatch(JSON.stringify(options),/PRIVATE_/)
  assert.equal(f.unrefs(),1)
})

test('其他系统不访问安装目录，任意一级链接、重定向和错误类型都不启动', async () => {
  const other = fixture()
  other.probe.platform = 'linux'
  await assert.rejects(startDesktop(undefined,other.probe),blocked)
  assert.deepEqual(other.inspected,[])
  for (const target of chain) {
    for (const issue of ['link','redirect','type']) {
      const f = fixture()
      const inspect = f.probe.inspect
      f.probe.inspect = async path => {
        const info = await inspect(path)
        if (path !== target) return info
        return {...info,isSymbolicLink:()=>issue==='link',
          isFile:()=>issue!=='type' && info.isFile(),isDirectory:()=>issue!=='type' && info.isDirectory()}
      }
      if (issue === 'redirect') f.probe.canonical = async path => path===target ? 'D:\\PRIVATE' : path
      await assert.rejects(startDesktop(undefined,f.probe),blocked)
      assert.equal(f.inspected.at(-1),target)
      assert.equal(f.launches.length,0)
    }
  }
})

test('预检后更换为硬链接、空文件或权限不足时中止，系统错误不外泄', async () => {
  for (const issue of ['hardlink','empty','access','missing']) {
    const f = fixture()
    assert.equal(await canStartDesktop(f.probe),true)
    const inspect = f.probe.inspect
    f.probe.inspect = async path => {
      if (issue === 'missing') throw Error('PRIVATE_MISSING')
      return {...await inspect(path),size:issue==='empty'?0:1234,nlink:issue==='hardlink'?2:1}
    }
    if (issue === 'access') f.probe.checkAccess = async () => {throw Error('PRIVATE_DENIED')}
    await assert.rejects(startDesktop(undefined,f.probe),blocked)
    assert.equal(f.launches.length,0)
  }
})

test('启动抛错或异步失败均返回简短提示，不重试也不回传系统路径', async () => {
  for (const synchronous of [true,false]) {
    const f = fixture()
    let count = 0
    f.probe.launch = () => {
      count++
      const failure = Error('PRIVATE_LAUNCH_ERROR ' + executable)
      if (synchronous) throw failure
      const child = Object.assign(new EventEmitter(),{unref:() => assert.fail()})
      queueMicrotask(() => child.emit('error',failure))
      return child
    }
    await assert.rejects(startDesktop(undefined,f.probe),blocked)
    assert.equal(count,1)
  }
})

test('等待核对时取消，最后一次异步权限检查完成后也不会拉起应用',async () => {
  for (const early of [true,false]) {
    const f = fixture()
    const controller = new AbortController()
    const cancel = () => controller.abort(Error('PRIVATE_REASON'))
    if (early) cancel()
    f.probe.checkAccess = async () => {await Promise.resolve();cancel()}
    await assert.rejects(startDesktop(controller.signal,f.probe),{name:'AbortError',message:'启动已取消。'})
    assert.equal(f.inspected.length,early ? 0 : chain.length)
    assert.equal(f.launches.length,0)
  }
})
