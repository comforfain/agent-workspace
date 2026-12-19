import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFile, mkdir, mkdtempDisposable, readFile, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'
import {isWorkspaceRunning, prepareWorkspace} from '../scripts/start-workspace.ts'

const entry = new URL('../启动工作台.cmd',import.meta.url)
const root = join(tmpdir(),'工作台 示例 & (demo)!')
type Launcher = NonNullable<Parameters<typeof prepareWorkspace>[2]>
type Kind = ReturnType<Launcher['kind']>
const build = 'run build -- --emptyOutDir=false'
const dependencies = 'ls --depth=0 --include=dev'

function fixture(options:{installed?:Kind; occupied?:boolean; running?:boolean; fail?:string; missing?:string} = {}) {
  const calls:string[] = []
  const logs:string[] = []
  let installed = options.installed ?? 'directory'
  const fake:Launcher = {
    async reserve() {
      calls.push('port')
      if (!options.occupied) return async () => { calls.push('release') }
    },
    async running() { calls.push('read'); return !!options.running },
    kind(file) {
      if (options.missing && file === join(root,options.missing)) return 'missing'
      return file === join(root,'node_modules') ? installed : 'file'
    },
    npm(cwd,args,quiet) {
      assert.equal(cwd,root)
      const command = args.join(' ')
      calls.push(command)
      assert.equal(quiet,['--version','ls'].includes(args[0]))
      if (command === options.fail) return false
      if (args[0] === 'ci') {
        assert.equal(installed,'missing')
        installed = 'directory'
      }
      return true
    },
    log(message) { logs.push(message) },
  }
  return {calls,logs,start:(env:NodeJS.ProcessEnv={})=>prepareWorkspace(root,env,fake)}
}

test('Windows 入口先检查 Node.js 24.12 的最低版本，再从自身位置运行启动程序',async()=>{
  const source = await readFile(entry,'utf8')
  assert.match(source,/^[\x00-\x7f]+$/)
  assert.doesNotMatch(source,/(?<!\r)\n|\r(?!\n)/)
  assert.match(source,/node\.exe "%~dp0scripts\\start-workspace\.ts"/)
  assert.doesNotMatch(source,/release\\|npm\.cmd ci|npm\.cmd run build/)
  const guard = /node\.exe -e "([^"]+)"/.exec(source)?.[1]
  assert.ok(guard)
  for (const node of ['18.17.0','23.99.0','24.9.1','24.11.9','24.12.0','24.20.0','25.0.0']) {
    const result = runInNewContext(guard,{process:{versions:{node},exit:(code:number)=>code}})
    assert.equal(result,['24.12.0','24.20.0','25.0.0'].includes(node) ? 0 : 1,node)
  }
})

test('在带中文、空格和标点的临时目录双击入口只调用同目录的模拟启动程序', {skip:process.platform !== 'win32'},async()=>{
  await using temp = await mkdtempDisposable(join(tmpdir(),'工作台 测试 & (demo)! '))
  await copyFile(entry,join(temp.path,'启动工作台.cmd'))
  await mkdir(join(temp.path,'scripts'))
  await writeFile(join(temp.path,'scripts','start-workspace.ts'),
    "import {basename} from 'node:path'; if (import.meta.main) console.log('stub:'+basename(process.argv[1]))")
  const child = spawnSync(process.env.ComSpec || 'cmd.exe',['/d','/c','启动工作台.cmd'],
    {cwd:temp.path,encoding:'utf8',input:'\r\n',windowsHide:true,timeout:10_000})
  assert.equal(child.status,0,child.stderr || child.stdout)
  assert.match(child.stdout,/stub:start-workspace\.ts/)
})

test('先占用默认端口，首次安装含开发依赖，已安装则只检查，构建不会清空 dist',async()=>{
  for (const installed of ['missing','directory'] as const) {
    const app = fixture({installed})
    assert.equal(await app.start({NODE_ENV:'production',AGENT_WORKSPACE_PORT:'4317'}),'ready')
    assert.deepEqual(app.calls,['port','--version',...(installed === 'missing' ? ['ci --include=dev'] : []),dependencies,build,'release'])
    assert.match(app.logs.join(''),/http:\/\/127\.0\.0\.1:4317\/.*保留这个窗口.*退出工作台/)
  }
})

test('已有实例时只提示地址，其他程序或正在启动时停止，不安装或构建',async()=>{
  for (const running of [true,false]) {
    const app = fixture({occupied:true,running,installed:'missing'})
    if (running) {
      assert.equal(await app.start(),'running')
      assert.match(app.logs.join(''),/已在运行.*127\.0\.0\.1:4317.*没有重新构建/)
    } else await assert.rejects(app.start(),/4317.*占用/)
    assert.deepEqual(app.calls,['port','read'])
  }
})

test('只核对默认首页，重定向、超时、错误页和其他程序都不当成已有工作台',async()=>{
  const html = await readFile(new URL('../index.html',import.meta.url),'utf8')
  const headers = {'Content-Type':'text/html; charset=utf-8'}
  let request:unknown
  let options:RequestInit|undefined
  const running = await isWorkspaceRunning(async (url,init)=>{
    request = url
    options = init
    return new Response(html,{headers})
  })
  assert.equal(running,true)
  assert.equal(request,'http://127.0.0.1:4317/')
  assert.equal(options?.redirect,'error')
  assert.ok(options?.signal)
  for (const response of [new Response(html),new Response('其他页面',{headers}),new Response(html,{headers,status:404}),
    new Response(' '.repeat(17000)+html,{headers}),new Response(null,{status:302})]) {
    assert.equal(await isWorkspaceRunning(async()=>response),false)
  }
  assert.equal(await isWorkspaceRunning(async()=>{throw new Error('timeout')}),false)
})

test('自定义启动保留给命令行，不检查端口或改动依赖',async()=>{
  for (const env of [{AGENT_WORKSPACE_PORT:'4880'},{AGENT_WORKSPACE_DATA_DIR:'D:/我的数据'}]) {
    const app = fixture()
    await assert.rejects(app.start(env),/自定义.*npm\.cmd start/)
    assert.deepEqual(app.calls,[])
  }
})

test('现有目录、文件或链接不自动重装，依赖缺失和各阶段失败均停止并释放端口',async()=>{
  const cases:[Parameters<typeof fixture>[0],RegExp][] = [
    [{missing:'package-lock.json',installed:'missing'},/完整解压/],
    [{fail:'--version'},/npm\.cmd/],
    [{installed:'missing',fail:'ci --include=dev'},/安装失败/],
    [{installed:'file'},/保留 node_modules/],
    [{installed:'other'},/保留 node_modules/],
    [{missing:'node_modules/.bin/vite.cmd'},/依赖不完整/],
    [{missing:'node_modules/.bin/tsc.cmd'},/依赖不完整/],
    [{fail:dependencies},/依赖不完整/],
    [{fail:build},/构建失败/],
    [{missing:'dist/index.html'},/构建失败/],
  ]
  for (const [options,message] of cases) {
    const app = fixture(options)
    await assert.rejects(app.start(),message)
    assert.equal(app.calls.at(-1),'release')
    assert.equal(app.calls.includes('ci --include=dev'),options?.fail === 'ci --include=dev')
    assert.equal(app.calls.includes(build),options?.fail === build || options?.missing === 'dist/index.html')
  }
})
