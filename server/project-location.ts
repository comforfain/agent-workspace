import {spawn, type SpawnOptions} from 'node:child_process'
import type {Dirent, Stats} from 'node:fs'
import {lstat, opendir, realpath} from 'node:fs/promises'
import {dirname, isAbsolute, join, relative, resolve, win32} from 'node:path'
import {isWindowsProjectPath} from '../shared/project-name.ts'
import {httpError} from './http-input.ts'

export type ProjectOpener = (path:string) => Promise<void>
type Location = 'available' | 'missing' | 'unavailable'

export async function projectLocation(path:string): Promise<Location> {
  if (!isAbsolute(path) || resolve(path) !== path || (process.platform === 'win32' && !isWindowsProjectPath(path))) {
    return 'unavailable'
  }
  // 仅当最近存在的父目录仍可访问，才能认定项目丢失。掉盘、共享断连、失效联接都不能当成已搬走。
  for (let current = path; ; current = dirname(current)) {
    let info:Stats
    try { info = await lstat(current) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && current !== dirname(current)) continue
      return 'unavailable'
    }
    try {
      if (!info.isDirectory() || info.isSymbolicLink() || relative(current, await realpath(current))) return 'unavailable'
      await (await opendir(current)).close()
      return current === path ? 'available' : 'missing'
    } catch { return 'unavailable' }
  }
}

async function requireAvailable(path:string) {
  const state = await projectLocation(path)
  if (state === 'missing') throw httpError(409, '找不到项目文件夹，请先核对项目位置。')
  if (state !== 'available') throw httpError(409, '暂时无法访问项目文件夹，请检查位置、磁盘连接和访问权限。')
}

// 按文件名累计逻辑字节数。只读文件元数据，含隐藏目录与依赖，跳过链接和特殊文件。
export async function projectSize(path:string, signal:AbortSignal, maxEntries = 100_000,
  visit?:(directory:string,item:Dirent,info?:Stats)=>void) {
  const deadline = performance.now() + 8_000
  const result = {bytes:0,files:0,partial:false}
  signal.throwIfAborted()
  await requireAvailable(path)
  const pending = [path]
  let entries = 0, directories = 0
  while (pending.length) {
    signal.throwIfAborted()
    if (performance.now() >= deadline) { result.partial = true; break }
    const current = pending.pop()!
    try {
      // 等待中的子目录可能已被替换。进入目录前再次核对自身及上级没有重定向。
      if (!(await lstat(current)).isDirectory() || relative(current, await realpath(current))) {
        result.partial = true
        continue
      }
      for await (const item of await opendir(current)) {
        signal.throwIfAborted()
        if (++entries > maxEntries || performance.now() >= deadline) return {...result,partial:true}
        if (item.name.includes('\uFFFD')) { result.partial = true; continue }
        if (!item.isFile()) visit?.(current,item)
        if (item.isSymbolicLink()) continue
        if (item.isDirectory()) {
          if (++directories > 10_000) return {...result,partial:true}
          pending.push(join(current, item.name))
        } else if (item.isFile()) {
          const info = await lstat(join(current, item.name)).catch(() => undefined)
          if (!info?.isFile() || !Number.isSafeInteger(result.bytes + info.size)) {
            result.partial = true
            continue
          }
          visit?.(current,item,info)
          result.files++
          result.bytes += info.size
        }
      }
    } catch {
      signal.throwIfAborted()
      result.partial = true
    }
  }
  signal.throwIfAborted()
  return result
}

type Explorer = {
  platform: NodeJS.Platform
  environment: NodeJS.ProcessEnv
  inspect: (path:string) => Promise<Pick<Stats,'isFile'|'isSymbolicLink'>>
  canonical: (path:string) => Promise<string>
  launch: (file:string, args:string[], options:SpawnOptions) => {
    once(event:'error'|'spawn', callback:()=>void): unknown
    unref(): void
  }
}

const local:Explorer = {platform:process.platform,environment:process.env,inspect:lstat,canonical:realpath,launch:spawn}

export function createProjectOpener(probe:Explorer = local): ProjectOpener | undefined {
  const root = probe.environment.SystemRoot || 'C:\\Windows'
  if (probe.platform !== 'win32' || !/^[A-Za-z]:\\Windows$/i.test(root)) return undefined
  const executable = win32.join(root, 'explorer.exe')
  const env = Object.fromEntries(Object.entries(probe.environment).filter(([key]) =>
    /^(TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|USERNAME|USERDOMAIN|COMPUTERNAME|HOMEDRIVE|HOMEPATH)$/i.test(key)))
  return async path => {
    await requireAvailable(path)
    const failure = httpError(409, '未能启动文件资源管理器，请复制项目路径后手动打开。')
    try {
      const info = await probe.inspect(executable)
      if (!info.isFile() || info.isSymbolicLink() || win32.relative(executable, await probe.canonical(executable))) throw failure
      // 从系统目录启动，项目路径仅作单个参数。资源管理器会接管窗口，启动后无需等待用户关闭。
      await new Promise<void>((resolve, reject) => {
        const child = probe.launch(executable, [path], {
          cwd:root, shell:false, detached:true, stdio:'ignore',
          env:{...env, SystemRoot:root, WINDIR:root, SystemDrive:root.slice(0,2), Path:win32.join(root,'System32') + ';' + root},
        })
        child.once('error', () => reject(failure))
        child.once('spawn', () => { child.unref(); resolve() })
      })
    } catch { throw failure }
  }
}
