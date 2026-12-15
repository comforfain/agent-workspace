import {lstat} from 'node:fs/promises'
import {posix, win32} from 'node:path'
import type {Stats} from 'node:fs'

const tools = ['node','npm','yarn','pnpm','bun','python','python3','py','go','cargo','java','mvn','gradle','dotnet','php']
const limits = {pathLength:32768, directories:64, depth:20, probes:1600}
type State = 'found' | 'missing' | 'unknown'
type Probe = {
  path: string
  windows: boolean
  drive?: string
  inspect: (file:string) => Promise<Pick<Stats,'isFile'|'isSymbolicLink'|'isDirectory'|'size'|'mode'>>
}

// 仅读取入口的元数据。found 不代表工具版本、执行权限和项目依赖都合适。
export async function detectProjectTools(names:readonly string[], probe:Probe = {
  path:process.env.PATH ?? '', windows:process.platform === 'win32', drive:process.env.SystemDrive, inspect:lstat,
}): Promise<Record<string,State>> {
  const requested = tools.filter(name=>names.includes(name))
  const result:Record<string,State> = Object.fromEntries(requested.map(name=>[name,'unknown']))
  if (!requested.length || !probe.path || probe.path.length > limits.pathLength) return result

  const paths = probe.windows ? win32 : posix
  const extensions = probe.windows ? ['.exe','.cmd','.bat','.com'] : ['']
  const key = (path:string) => probe.windows ? path.toLowerCase() : path
  const directories = new Map<string,string>()
  let partial = false
  for (const raw of probe.path.split(paths.delimiter)) {
    const dir = raw.trim().replace(/^"([^"]+)"$/, '$1')
    if (!dir || !paths.isAbsolute(dir) || /["\x00-\x1f]/.test(dir)) continue
    // 不碰 UNC、设备路径和盘符不明的路径。Windows 的其他盘符也可能指向网络共享。
    if (probe.windows) {
      if (!/^[a-z]:[\\/][^:]*$/i.test(dir)) continue
      if (key(dir.slice(0,2)) !== key(probe.drive ?? '')) {partial = true; continue}
    } else if (dir.startsWith('//')) continue
    const absolute = paths.resolve(dir)
    if (!probe.windows && /^\/net(?:\/|$)/.test(absolute)) continue
    if (directories.has(key(absolute))) continue
    if (directories.size >= limits.directories) {partial = true; break}
    directories.set(key(absolute),absolute)
  }
  if (!directories.size) return result

  let count = 0
  const folders = new Map<string,State>()
  async function check(file:string, folder:boolean):Promise<State> {
    if (++count > limits.probes) return 'unknown'
    try {
      const info = await probe.inspect(file)
      if (info.isSymbolicLink()) return 'unknown'
      if (folder) return info.isDirectory() ? 'found' : 'missing'
      return info.isFile() && info.size > 0 && (probe.windows || (info.mode & 0o111) !== 0) ? 'found' : 'missing'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown'
    }
  }
  async function checkFolder(dir:string):Promise<State> {
    // 逐层排除指向外部的链接或目录联接。不同 PATH 项共享上层目录的检查结果。
    let current = paths.parse(dir).root
    const segments = dir.slice(current.length).split(paths.sep).filter(Boolean)
    if (segments.length > limits.depth) return 'unknown'
    for (const part of segments) {
      current = paths.join(current,part)
      const id = key(current)
      const state = folders.get(id) ?? await check(current,true)
      folders.set(id,state)
      if (state !== 'found') return state
    }
    return 'found'
  }

  const uncertain = new Set<string>()
  for (const dir of directories.values()) {
    const pending = requested.filter(name=>result[name] !== 'found')
    if (!pending.length) break
    if (count >= limits.probes) {partial = true; break}
    const state = await checkFolder(dir)
    if (state === 'unknown') partial = true
    if (state !== 'found') continue
    const store = probe.windows && dir.split(paths.sep).some(part=>key(part) === 'windowsapps')
    await Promise.all(pending.map(async name => {
      if (store && (name === 'python' || name === 'python3' || name === 'py')) return
      for (const extension of extensions) {
        const entry = await check(paths.join(dir,name+extension),false)
        if (entry === 'unknown') uncertain.add(name)
        if (entry === 'found') {result[name] = 'found'; break}
      }
    }))
  }
  if (!partial) for (const name of requested) {
    if (result[name] !== 'found' && !uncertain.has(name)) result[name] = 'missing'
  }
  return result
}
