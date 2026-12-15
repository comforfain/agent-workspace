import {spawn, type SpawnOptions} from 'node:child_process'
import {constants, type Stats} from 'node:fs'
import {access, lstat, realpath} from 'node:fs/promises'
import {win32} from 'node:path'

const directory = 'C:\\Program Files\\Docker\\Docker'
const executable = win32.join(directory,'Docker Desktop.exe')
const failure = '暂时不能自动打开 Docker Desktop。请手动打开后再点「重新检查」。'

type DesktopProbe = {
  platform: NodeJS.Platform
  environment: NodeJS.ProcessEnv
  inspect: (path:string) => Promise<Pick<Stats,'isFile'|'isDirectory'|'isSymbolicLink'|'size'|'nlink'>>
  canonical: (path:string) => Promise<string>
  checkAccess: (path:string,mode:number) => Promise<void>
  launch: (path:string,args:string[],options:SpawnOptions) => {
    once(event:'error'|'spawn', callback:()=>void): unknown
    unref(): void
  }
}
const local: DesktopProbe = {
  platform:process.platform, environment:process.env, inspect:lstat, canonical:realpath, checkAccess:access, launch:spawn,
}

// 只认固定安装位置，逐层拒绝符号链接、目录联接和重定向。元数据不能证明厂商签名。
export async function canStartDesktop(probe:DesktopProbe = local): Promise<boolean> {
  if (probe.platform !== 'win32') return false
  try {
    const root = win32.parse(executable).root
    let path = ''
    for (const part of [root,...executable.slice(root.length).split(win32.sep)]) {
      path = win32.join(path,part)
      const info = await probe.inspect(path)
      if (info.isSymbolicLink() || (await probe.canonical(path)).toLowerCase() !== path.toLowerCase()) return false
      if (path === executable) {
        if (!info.isFile() || info.nlink !== 1 || !(info.size > 0)) return false
      } else if (!info.isDirectory()) return false
    }
    await probe.checkAccess(executable,constants.R_OK | constants.X_OK)
    return true
  } catch { return false }
}

// 不传工作台凭据、项目路径、Electron/Node 启动参数或自定义 Docker 连接配置。
function desktopEnvironment(source: NodeJS.ProcessEnv) {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) =>
    /^(?:SystemRoot|SystemDrive|WINDIR|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|USERNAME|USERDOMAIN|COMPUTERNAME|HOMEDRIVE|HOMEPATH)$/i.test(name)))
  return {...env,ProgramFiles:'C:\\Program Files',Path:'C:\\Windows\\System32;C:\\Windows;' + directory + '\\resources\\bin'}
}

// 点击确认时重新核对安装路径。进程已启动不等于引擎已就绪，后续仍由工作台检查本机镜像。
export async function startDesktop(signal?:AbortSignal, probe:DesktopProbe = local): Promise<void> {
  if (signal?.aborted) throw new DOMException('启动已取消。','AbortError')
  const available = await canStartDesktop(probe)
  // 不给 spawn 传 signal。取消只阻止尚未发起的启动，不退出已经打开的 Docker。
  if (signal?.aborted) throw new DOMException('启动已取消。','AbortError')
  if (!available) throw Error(failure)
  try {
    await new Promise<void>((resolve,reject) => {
      const child = probe.launch(executable,[],{
        cwd:directory,env:desktopEnvironment(probe.environment),shell:false,windowsHide:true,
        detached:true,stdio:'ignore',
      })
      child.once('error',() => reject(Error(failure)))
      child.once('spawn',() => {
        child.unref()
        resolve()
      })
    })
  } catch { throw Error(failure) }
}
