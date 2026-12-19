import assert from 'node:assert/strict'
import test from 'node:test'
import {createProjectFolderPicker, makeProjectFolderPicker} from '../server/project-folder-picker.ts'
import {isWindowsProjectPath} from '../shared/project-name.ts'

const signal = () => new AbortController().signal
const failure = {statusCode: 409, message: /粘贴.*路径/}

test('只有 Windows 提供文件夹选择功能，检测时不启动程序', () => {
  assert.equal(typeof createProjectFolderPicker(), process.platform === 'win32' ? 'function' : 'undefined')
})

test('完整的 Windows 路径须包含盘符和根目录或网络共享名', async () => {
  for (const path of ['D:\\','d:/项目/布局','\\\\my-host\\share','\\\\server\\共享\\项目']) {
    assert.equal(isWindowsProjectPath(path),true,path)
    assert.equal(await makeProjectFolderPicker(async()=>Buffer.from(path))(signal()),path)
  }
  for (const path of ['C:', 'C:子目录', '相对路径','\\目录','/目录','\\\\server','\\\\server\\','\\\\?\\C:\\dir','\\\\.\\pipe\\dir']) {
    assert.equal(isWindowsProjectPath(path),false,path)
  }
})

test('系统路径异常时不尝试从项目目录或网络地址启动程序', async () => {
  let calls = 0
  for (const SystemRoot of ['.', '\\Windows', '..\\Windows', '\\\\host\\share', 'C:\\a\\..\\b', 'C:\\a;D:\\b']) {
    const pick = makeProjectFolderPicker(async () => { calls++; return Buffer.from('cancel') }, {SystemRoot})
    await assert.rejects(pick(signal()), failure)
  }
  assert.equal(calls, 0)
})

test('只启动系统的固定脚本，保留中文路径，不继承项目命令、私密配置和搜索路径', async () => {
  const path = "D:\\老项目 & 测试\\书店 (2026)\\Tom's 清单 🚀"
  const directory = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0'
  const calls: string[][] = []
  const pick = makeProjectFolderPicker(async (file, args, options) => {
    assert.equal(file, directory + '\\powershell.exe')
    assert.equal(options.cwd, directory)
    assert.equal(options.shell, false)
    assert.equal(options.windowsHide, true)
    assert.equal(options.encoding, 'buffer')
    assert.equal(options.killSignal, 'SIGKILL')
    assert.ok(options.signal && !options.signal.aborted)
    assert.ok(options.maxBuffer && options.maxBuffer <= 32768)
    assert.equal(options.env?.USERPROFILE, 'C:\\Users\\example')
    assert.doesNotMatch(JSON.stringify(options.env), /PRIVATE_/)
    assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command'])
    const script = args.at(-1)!
    assert.match(script, /FolderBrowserDialog/)
    assert.match(script, /ShowNewFolderButton\s*=\s*\$false/)
    assert.match(script, /\$owner\.TopMost\s*=\s*\$true/)
    assert.match(script, /Screen\]::FromPoint/)
    assert.match(script, /\$owner\.Show\(\)[\s\S]*\$owner\.Activate\(\)[\s\S]*\$dialog\.ShowDialog\(\$owner\)/)
    assert.match(script, /\$owner\.Dispose\(\)/)
    assert.match(script, /\.Dispose\(\)/)
    assert.doesNotMatch(script, /Get-ChildItem|New-Item|Set-Content|ExecutionPolicy|Invoke-Expression|老项目/i)
    calls.push(args)
    return Buffer.from(calls.length === 1 ? path : 'cancel')
  }, {SystemRoot:'C:\\Windows', USERPROFILE:'C:\\Users\\example', Path:'PRIVATE_PATH',
    PSModulePath:'PRIVATE_PS', OPENAI_API_KEY:'PRIVATE_KEY', NODE_OPTIONS:'PRIVATE_NODE'})
  assert.equal(await pick(signal()), path)
  assert.equal(await pick(signal()), null)
  assert.deepEqual(calls[0], calls[1])
})

test('正在选择时不重复启动，断开会取消进程并丢弃迟到的路径，随后可以再选', async () => {
  const pending = Promise.withResolvers<Buffer>()
  let calls = 0
  let stopped = 0
  const pick = makeProjectFolderPicker(async (_, __, options) => {
    calls++
    options.signal!.addEventListener('abort', () => stopped++, {once:true})
    return calls === 1 ? pending.promise : Buffer.from('D:\\')
  })
  assert.equal(await pick(AbortSignal.abort()), null)
  assert.equal(calls, 0)
  const user = new AbortController()
  const first = pick(user.signal)
  await assert.rejects(pick(signal()), {statusCode:409, message:/正在选择/})
  user.abort()
  assert.equal(stopped, 1)
  pending.resolve(Buffer.from('C:\\旧项目'))
  assert.equal(await first, null)
  assert.equal(await pick(signal()), 'D:\\')
  assert.equal(calls, 2)
})

test('超时会向启动器发出终止信号并释放占用，正常结束清除计时器', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let stopped = 0
  const pick = makeProjectFolderPicker(async (_, __, options) => new Promise<Buffer>((resolve, reject) => {
    options.signal!.addEventListener('abort', () => { stopped++; reject(Error('PRIVATE_ABORT')) })
    if (stopped) resolve(Buffer.from('cancel'))
  }))
  const pending = pick(signal())
  t.mock.timers.tick(120_000)
  await assert.rejects(pending, {statusCode:408, message:/粘贴.*路径/})
  assert.equal(await pick(signal()), null)
  t.mock.timers.tick(120_000)
  assert.equal(stopped, 1)
})

test('启动失败或输出异常时只提示手动粘贴，不回传系统错误或路径', async () => {
  for (const value of [undefined, Buffer.of(255), ...['', 'abc', 'D:relative', '\\folder', 'C:\\a\nC:\\b', '\\\\.\\pipe\\abc',
    'D:\\abc\0', 'C:\\' + 'x'.repeat(8190)].map(s => Buffer.from(s))]) {
    const pick = makeProjectFolderPicker(async () => {
      if (!value) throw Error('PRIVATE_PROCESS_FAILURE C:\\PRIVATE_PATH')
      return value
    })
    await assert.rejects(pick(signal()), failure)
    await assert.rejects(pick(signal()), (error: Error) => !error.message.includes('PRIVATE_'))
  }
})
