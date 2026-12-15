import type {Dirent} from 'node:fs'
import {lstat, opendir, realpath} from 'node:fs/promises'
import {homedir} from 'node:os'
import {dirname, isAbsolute, join, relative} from 'node:path'
import {diskFile, readRegular} from './competition-diff.ts'
import {excludeProjectPath, sensitiveContents} from './project-scope.ts'

type Manager = 'npm' | 'pnpm' | 'yarn' | 'bun'
export type ProjectFacts = {
  dir: string
  files: string[]
  manifest?: {manager?: Manager; scripts: string[]; dependencies: string[]}
  invalidPackage?: boolean
  python: string[]
  hasNodeModules: boolean
  hasVenv: boolean
  hasFiles?: boolean
}

const limits = {entries:10000, directories:96, parts:16, files:192, manifestBytes:128*1024, dependencies:384}
const components = new Set(['frontend','backend','client','server','web','api','app','ui'])
const scripts = ['dev','start','serve','build','test','test:unit','test:e2e','check','lint','preview','typecheck']
const packages = new Set(['django','flask','fastapi','uvicorn','pytest','unittest','streamlit','gradio',
  'pyside6','pyqt5','pyqt6','tornado','flet','pyramid','aiohttp'])
const markers = new Set([
  'package.json','package-lock.json','npm-shrinkwrap.json','yarn.lock','pnpm-lock.yaml','pnpm-workspace.yaml',
  'bun.lock','bun.lockb','tsconfig.json','angular.json','deno.json','deno.jsonc','svelte.config.js',
  'pyproject.toml','requirements.txt','requirements-dev.txt','setup.py','setup.cfg','Pipfile','Pipfile.lock',
  'poetry.lock','uv.lock','pytest.ini','conftest.py','tox.ini','manage.py','app.py','main.py','server.py','__main__.py','wsgi.py','asgi.py','start.cmd',
  'index.html','index.htm','index.php','composer.json','artisan','phpunit.xml','phpunit.xml.dist',
  'pom.xml','mvnw','mvnw.cmd','build.gradle','build.gradle.kts','settings.gradle','settings.gradle.kts','gradlew','gradlew.bat',
  'Cargo.toml','Cargo.lock','go.mod','go.sum','go.work','main.go','Program.cs','global.json','Gemfile','Rakefile',
  'pubspec.yaml','CMakeLists.txt','Makefile','Dockerfile','compose.yml','compose.yaml','docker-compose.yml','docker-compose.yaml',
])
const projectFile = /\.(?:csproj|fsproj|vbproj|sln|slnx)$/i
const entry = /^(?:(?:index|main|app|server|App)\.[cm]?[tj]sx?|App\.vue)$/
const config = /^(?:vite|vitest|vue|next|nuxt|astro|jest|playwright|webpack|remix|svelte)\.config\.[cm]?[tj]s$/
const test = /^(?:test(?:s|_.+)?\.py|.+_test\.(?:py|go|dart|rb)|.+_spec\.rb|.+(?:Tests?|Spec)\.(?:java|kt|cs|php)|(?:.+[._-])?(?:test|spec)(?:[._-].+)?\.[cm]?[jt]sx?)$/i
const unsafeName = /(?:^|[./_-])(?:secrets?|passwords?|passwd|tokens?|credentials?|(?:api|private)[_-]?keys?)(?:[./_-]|$)/i
const safeName = (name: string) => /^[\p{L}\p{N}_][\p{L}\p{M}\p{N} ._-]{0,95}$/u.test(name) &&
  !/[. ]$/.test(name) && !unsafeName.test(name) && !excludeProjectPath(name) && !sensitiveContents(Buffer.from(name))
const object = (entry: unknown): entry is Record<string,unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry)

function extractPackage(text: string) {
  const value:unknown = JSON.parse(text)
  if (!object(value)) throw Error()
  const actions = value.scripts ?? {}
  if (!object(actions)) throw Error()
  const available = scripts.filter(key => {
    const body = actions[key]
    return typeof body === 'string' && !!body.trim() &&
      !/^(?:echo\s+["']?(?:error:\s*)?no test specified["']?(?:\s*(?:&&|;)\s*exit\s+[01])?|exit\s+[01])\s*;?$/i.test(body.trim())
  })
  const manager = typeof value.packageManager === 'string' ?
    /^(npm|pnpm|yarn|bun)(?:@\d[\w.+-]*)?$/.exec(value.packageManager)?.[1] as Manager | undefined : undefined
  const dependencies = new Set<string>()
  for (const group of [value.dependencies,value.devDependencies,value.peerDependencies,value.optionalDependencies]) {
    if (!object(group)) continue
    for (const name of Object.keys(group)) {
      if (typeof group[name] !== 'string' || !/^(?:@[a-z0-9][\w.-]{0,63}\/)?[a-z0-9][\w.-]{0,63}$/.test(name) ||
          unsafeName.test(name) || sensitiveContents(Buffer.from(name))) continue
      dependencies.add(name)
    }
  }
  return {manager, scripts:available, dependencies:[...dependencies].sort()}
}

// 仅识别常见依赖声明，不执行项目、不解析远程包，也不从描述、注释或命令中推测依赖。
function pythonFacts(name: string, text: string, found: Set<string>) {
  let section = '', inList = false
  const add = (word?: string) => { if (word && packages.has(word)) found.add(word) }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#',1)[0].trim().toLowerCase()
    if (name === 'requirements.txt') {
      add(/^([a-z0-9_.-]+)(?=\s*(?:$|[~!<=>;@\[]))/.exec(line)?.[1])
      continue
    }
    const heading = /^\[([\w.-]+)\]$/.exec(line)
    if (heading) {
      section = heading[1]
      inList = false
      if (section === 'tool.pytest.ini_options') add('pytest')
    } else if (/^tool\.poetry(?:\.group\.[\w-]+)?\.(?:dev-)?dependencies$/.test(section)) {
      add(/^["']?([\w.-]+)["']?\s*=/.exec(line)?.[1])
    } else {
      if (section === 'project' && /^dependencies\s*=\s*\[/.test(line) ||
          ['project.optional-dependencies','dependency-groups'].includes(section) && /^[\w.-]+\s*=\s*\[/.test(line)) inList = true
      if (!inList) continue
      for (const match of line.matchAll(/(?:^|[\[,])\s*["']([\w.-]+)(?=[\s"'<>=!~@;\[])/g)) add(match[1])
      if (line.endsWith(']')) inList = false
    }
  }
}

const key = (name:string) => process.platform === 'win32' ? name.toLowerCase() : name
const child = (dir:string,name:string) => dir === '.' ? name : dir + '/' + name
const present = async (path:string) => lstat(path).catch((e:NodeJS.ErrnoException) => {
  if (e.code !== 'ENOENT') throw e
})

export async function readProjectFacts(root: string, excluded: readonly string[] = []): Promise<{parts: ProjectFacts[]; partial: boolean}> {
  const ignored = new Set(excluded.map(p => key(p.replaceAll('\\','/').replace(/^\.\//,'').replace(/\/+$/,''))))
  const parts: ProjectFacts[] = []
  let entries = 0, directories = 0, partial = false
  const environment = (name:string) => name === 'node_modules' || name === '.venv' || name === 'venv'

  async function list(dir:string, presenceOnly = false) {
    const items:Dirent[] = []
    const path = join(root,dir)
    if (++directories > limits.directories || entries >= limits.entries) { partial = true; return items }
    try {
      if (!(await lstat(path)).isDirectory() || relative(path,await realpath(path))) throw Error()
      if (dir !== '.' && await present(join(path,'.git'))) return items
      for await (const item of await opendir(path)) {
        if (++entries > limits.entries) { partial = true; break }
        const {name} = item
        // 未识别的普通资料也算非空，但只有通过名称校验的标志文件可进入结果。
        if (!environment(name) && (ignored.has(key(child(dir,name))) ||
            (item.isFile() ? excludeProjectPath(name) : !safeName(name)))) continue
        if (item.isSymbolicLink()) { partial = true; continue }
        if (presenceOnly && environment(name)) continue
        items.push(item)
        if (presenceOnly) break
      }
    } catch { partial = true }
    return items
  }

  async function inspect(dir:string, items:Dirent[]) {
    const facts:ProjectFacts = {dir,files:[],python:[],hasNodeModules:false,hasVenv:false}
    const python = new Set<string>()
    async function note(name:string) {
      if (facts.files.length >= limits.files) {partial = true; return}
      try {
        const file = await diskFile(root,child(dir,name),true)
        if (file?.kind !== 'regular') throw Error()
        facts.files.push(name)
        if (!['package.json','requirements.txt','pyproject.toml'].includes(name)) return
        // 复用快照的句柄校验，避免在检查和读取之间文件被替换为链接。
        const bytes = await readRegular(file,limits.manifestBytes)
        if (!bytes || bytes.includes(0) || sensitiveContents(bytes)) throw Error()
        const text = new TextDecoder('utf8',{fatal:true}).decode(bytes)
        if (name === 'package.json') {
          facts.manifest = extractPackage(text)
          if (facts.manifest.dependencies.length > limits.dependencies) {
            facts.manifest.dependencies.length = limits.dependencies
            partial = true
          }
        } else pythonFacts(name,text,python)
      } catch {
        partial = true
        if (name === 'package.json') facts.invalidPackage = true
      }
    }
    for (const item of items) {
      const {name} = item
      if (item.isDirectory()) {
        if (name === 'node_modules') facts.hasNodeModules = true
        if (name === 'venv' || name === '.venv') facts.hasVenv = true
      } else if (item.isFile() && safeName(name) && (markers.has(name) || entry.test(name) || config.test(name) ||
            projectFile.test(name) || test.test(name))) await note(name)
    }
    for (const folder of ['src','public','tests','test','__tests__','dns_rule_engine']) {
      if (!items.some(i => i.isDirectory() && i.name === folder)) continue
      for (const sub of await list(child(dir,folder))) {
        const {name} = sub
        if (!sub.isFile() || !safeName(name)) continue
        if (folder === 'dns_rule_engine' ? ['web.py','web_ui.html','__init__.py','__main__.py'].includes(name) :
            folder === 'public' ? name === 'index.html' :
            folder === 'src' ? entry.test(name) || ['main.rs','lib.rs','main.py','main.go'].includes(name) || test.test(name) :
            ['__init__.py','conftest.py'].includes(name) || test.test(name)) await note(folder+'/'+name)
      }
    }
    // 组件必须有独立标志，不把主项目里的 server/index.ts 或 web/App.tsx 误认为另一个程序。
    if (dir !== '.' && !facts.files.some(f => markers.has(f) || config.test(f) || projectFile.test(f) ||
        ['public/index.html','src/main.py','dns_rule_engine/web.py'].includes(f))) return
    facts.hasFiles = items.some(i => i.isFile() && !environment(i.name)) || facts.files.length > 0
    // 只有根目录没有常规文件时才需要区分空目录和纯资料目录，不读取资料正文。
    if (!facts.hasFiles) {
      for (const item of items) {
        if (!item.isDirectory() || environment(item.name)) continue
        if ((await list(child(dir,item.name),true)).length) {facts.hasFiles = true; break}
      }
    }
    facts.python = [...python].sort()
    facts.files.sort()
    parts.push(facts)
  }

  if (!isAbsolute(root) || dirname(root) === root || !relative(root,homedir()) || root.split(/[\\/]/).some(s => /^\.git$/i.test(s))) {
    return {parts,partial:true}
  }
  const top = await list('.')
  await inspect('.',top)
  const nested:string[] = []
  for (const item of top) {
    if (!item.isDirectory()) continue
    if (components.has(item.name)) nested.push(item.name)
    if (item.name === 'apps' || item.name === 'packages') {
      for (const sub of await list(item.name)) {
        if (sub.isDirectory() && safeName(sub.name)) nested.push(item.name+'/'+sub.name)
      }
    }
  }
  for (const dir of nested.sort()) {
    if (parts.length >= limits.parts || directories >= limits.directories) {partial = true; break}
    await inspect(dir,await list(dir))
  }
  return {parts,partial}
}
