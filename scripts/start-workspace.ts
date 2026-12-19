import {spawnSync} from 'node:child_process'
import {lstatSync} from 'node:fs'
import {createServer} from 'node:net'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const address = 'http://127.0.0.1:4317/'
const port = 4317
type Launcher = {
  reserve:() => Promise<(() => Promise<void>) | undefined>
  running:() => Promise<boolean>
  kind:(file:string) => 'missing' | 'file' | 'directory' | 'other'
  npm:(root:string,args:string[],quiet:boolean) => boolean
  log:(message:string) => void
}

// 准备期间占住本机端口，避免连续双击同时执行安装。真正服务启动前立即释放。
function reservePort():ReturnType<Launcher['reserve']> {
  return new Promise((resolve,reject) => {
    const guard = createServer(socket => socket.destroy())
    guard.once('error', (error:NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(undefined)
      else reject(new Error('无法确认本机 4317 端口是否可用，请检查网络设置后重试。'))
    })
    guard.listen({host:'127.0.0.1',port,exclusive:true}, () => {
      resolve(() => new Promise<void>(done => guard.close(() => done())))
    })
  })
}

// 仅辨认工作台首页，不请求项目、会话或账号信息，不跟随重定向。
export async function isWorkspaceRunning(get = fetch) {
  try {
    const response = await get(address,{redirect:'error',signal:AbortSignal.timeout(2500)})
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (response.status !== 200 || type !== 'text/html' || !response.body) {
      await response.body?.cancel()
      return false
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let html = '', bytes = 0
    try {
      while (true) {
        const {done,value} = await reader.read()
        if (done) return html.includes('<title>Agent Workspace · 本地协作工作台</title>') && html.includes('id="root"')
        bytes += value.byteLength
        if (bytes > 16_384) return false
        html += decoder.decode(value,{stream:true})
      }
    } finally { await reader.cancel() }
  } catch { /* 其他程序、正在启动的窗口和超时都不能视作端口空闲。 */ }
  return false
}

const local: Launcher = {
  reserve:reservePort, running:isWorkspaceRunning, log:console.log,
  kind(file) {
    // 无权限、普通文件和失效的目录链接都不等同于 node_modules 不存在。
    const stat = lstatSync(file,{throwIfNoEntry:false})
    if (!stat) return 'missing'
    return stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other'
  },
  npm(root,args,quiet) {
    // 只把固定选项交给 cmd。中文、空格或括号路径始终通过 cwd 传递。
    const result = spawnSync(process.env.ComSpec || 'cmd.exe',['/d','/c','npm.cmd',...args],
      {cwd:root,stdio:quiet ? 'ignore' : 'inherit'})
    return result.status === 0
  },
}

export async function prepareWorkspace(root:string, env:NodeJS.ProcessEnv, launcher = local) {
  if ((env.AGENT_WORKSPACE_PORT ?? String(port)) !== String(port) || env.AGENT_WORKSPACE_DATA_DIR) {
    throw new Error('检测到自定义端口或数据目录。请在项目目录用 npm.cmd start 按原配置启动。')
  }
  const release = await launcher.reserve()
  if (!release) {
    if (!await launcher.running()) throw new Error('本机 4317 端口正被占用，可能有另一个窗口正在启动。请稍后重试，或检查占用端口的程序。')
    launcher.log('工作台已在运行，请打开 '+address+'。本次没有重新构建或启动。退出时请在页面点击「退出工作台」。')
    return 'running'
  }
  try {
    const kind = (name:string) => launcher.kind(join(root,name))
    const files = ['server/index.ts','package.json','package-lock.json','tsconfig.json','index.html','web/main.tsx']
    const missing = files.find(file => kind(file) !== 'file')
    if (missing) throw new Error('缺少工作台文件 '+missing+'。请完整解压源码包后再试。')
    if (!launcher.npm(root,['--version'],true)) throw new Error('无法使用 npm.cmd，请安装包含 npm 的 Node.js 24.12 或更高版本。')
    if (kind('node_modules') === 'missing') {
      launcher.log('首次启动，正在安装依赖。请保持网络连接，等待安装完成。')
      if (!launcher.npm(root,['ci','--include=dev'],false)) throw new Error('依赖安装失败。请检查网络和上方 npm 提示。若已留下不完整的依赖目录，请在新文件夹完整解压后重试。')
    }
    if (kind('node_modules') !== 'directory' ||
        !['tsc.cmd','vite.cmd'].every(name => kind('node_modules/.bin/'+name) === 'file') ||
        !launcher.npm(root,['ls','--depth=0','--include=dev'],true)) {
      throw new Error('本机依赖不完整或版本不符。已保留 node_modules，不会自动重装。请检查依赖，或在新文件夹完整解压后重试。')
    }
    launcher.log('正在检查代码并准备工作台页面，请保留这个窗口。')
    if (!launcher.npm(root,['run','build','--','--emptyOutDir=false'],false) || kind('dist/index.html') !== 'file') {
      throw new Error('工作台页面构建失败，未启动服务。请查看上方错误。')
    }
    launcher.log('看到 Agent Workspace 和网址后，请打开 '+address+'。使用时保留这个窗口，退出时在页面点击「退出工作台」。')
    return 'ready'
  } finally { await release() }
}

if (import.meta.main) {
  try {
    const root = fileURLToPath(new URL('../',import.meta.url))
    const result = await prepareWorkspace(root,process.env)
    if (result === 'running') process.exitCode = 10 // 启动入口保留提示，等用户按键后正常退出。
    else {
      process.chdir(root)
      await import('../server/index.ts')
    }
  } catch (reason) {
    console.error(reason instanceof Error ? reason.message : '工作台启动失败，请检查本地配置。')
    process.exitCode = 1
  }
}
