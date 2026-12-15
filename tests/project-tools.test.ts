import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {lstat, mkdir, mkdtempDisposable, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {detectProjectTools} from '../server/project-tools.ts'

function metadata(kind:'directory'|'link'|'file', mode = 0o755, size = 10) {
  return {isFile:()=>kind === 'file',isDirectory:()=>kind === 'directory',isSymbolicLink:()=>kind === 'link',mode,size}
}

function fixture(path:string, entries:Record<string,ReturnType<typeof metadata>|string>) {
  const visited:string[] = []
  const probe = {windows:true, drive:'C:', path, inspect:async (file:string) => {
    visited.push(file)
    const entry = entries[file.replaceAll('\\','/')]
    if (entry && typeof entry !== 'string') return entry
    throw Object.assign(Error('PRIVATE_LOCATION'),{code:entry || 'ENOENT'})
  }}
  return {visited,probe}
}

test('仅从固定名单里判断入口，兼容 Windows 常用脚本，并跳过相对路径、UNC 和设备路径', async () => {
  const {visited,probe} = fixture(';"C:/Node Apps";c:/NODE APPS;.;./bin;C:local;/root;\\\\host\\share;\\\\?\\C:\\other;C:/tool:ads',{
    'C:/Node Apps':metadata('directory'), 'C:/Node Apps/node.exe':metadata('file'),
    'C:/Node Apps/npm.cmd':metadata('file'), 'C:/Node Apps/gradle.bat':metadata('file'),
    'C:/Node Apps/mvn.com':metadata('file'), 'C:/Node Apps/php.exe':metadata('directory'),
  })
  const tools = await detectProjectTools(['node','node','npm','gradle','mvn','php','../node','cmd','__proto__','private'],probe)
  assert.deepEqual(tools,{node:'found',npm:'found',gradle:'found',mvn:'found',php:'missing'})
  assert.ok(visited.every(p=>p.startsWith('C:\\Node Apps')))
  assert.equal(new Set(visited).size,visited.length)
  assert.doesNotMatch(JSON.stringify(tools),/Node Apps|private/i)
})

test('WindowsApps 里的 Python 别名不当成已安装，也不会拦住后面的真实入口', async () => {
  const {probe,visited} = fixture('C:/windowsAPPS',{
    'C:/windowsAPPS':metadata('directory'),'C:/windowsAPPS/python.exe':metadata('file'),
    'C:/windowsAPPS/py.exe':metadata('file'),'C:/windowsAPPS/python3.exe':metadata('file'),
    'C:/real':metadata('directory'),'C:/real/python.exe':metadata('file'),
  })
  const names = ['python','python3','py']
  assert.deepEqual(await detectProjectTools(names,probe),{python:'missing',python3:'missing',py:'missing'})
  assert.equal(visited.length,1)
  assert.deepEqual(await detectProjectTools(names,{...probe,path:probe.path+';C:/real'}),{python:'found',python3:'missing',py:'missing'})
})

test('链接、无法确认的映射盘和目录权限异常不会被跟随，也不误报工具缺失', async () => {
  const {visited,probe} = fixture('Z:/network;C:/redirect/bin;C:/locked;C:/safe',{
    'C:/redirect':metadata('link'),'C:/locked':'EACCES','C:/safe':metadata('directory'),
    'C:/safe/node.exe':metadata('file'),
  })
  assert.deepEqual(await detectProjectTools(['npm','node'],probe),{node:'found',npm:'unknown'})
  assert.ok(!visited.some(file=>/network|redirect\\|locked\\/.test(file)))
})

test('单个工具的链接或权限错误不影响其他工具，空文件不算入口', async () => {
  const {probe} = fixture('C:/bin',{
    'C:/bin':metadata('directory'),'C:/bin/yarn.exe':metadata('link'),'C:/bin/bun.exe':'EPERM',
    'C:/bin/npm.cmd':metadata('file',0o755,0),'C:/bin/pnpm.cmd':metadata('file'),
  })
  assert.deepEqual(await detectProjectTools(['yarn','bun','npm','pnpm','java'],probe),
    {yarn:'unknown',bun:'unknown',npm:'missing',pnpm:'found',java:'missing'})
})

test('Unix 的入口要求执行位，不在相对路径、网络路径或嵌套目录里继续查找', async () => {
  const {visited,probe} = fixture('./bin://server/bin:/net/share:/local/../net/share:/usr/bin',{
    '/usr':metadata('directory'),'/usr/bin':metadata('directory'),
    '/usr/bin/go':metadata('file'),'/usr/bin/cargo':metadata('file',0o600),
  })
  assert.deepEqual(await detectProjectTools(['go','cargo','dotnet'],{...probe,windows:false}),
    {go:'found',cargo:'missing',dotnet:'missing'})
  assert.deepEqual(visited,['/usr','/usr/bin','/usr/bin/go','/usr/bin/cargo','/usr/bin/dotnet'])
})

test('异常或过长的 PATH、空请求和超额检查均受限，不把未完成的判断当作缺少工具', async () => {
  const {visited,probe} = fixture('',{})
  for (const path of ['', 'relative', 'C:/'+ 'a'.repeat(32768), 'C:/'+ 'a/'.repeat(21)]) {
    assert.deepEqual(await detectProjectTools(['node'],{...probe,path}),{node:'unknown'})
  }
  assert.deepEqual(await detectProjectTools(['cmd.exe','private'],{...probe,path:'C:/bin'}),{})
  assert.equal(visited.length,0)
  const path = Array.from({length:90},(_,i)=>'C:/tool'+i).join(';')
  let calls = 0
  const result = await detectProjectTools(['node','npm','python','go','php','java','dotnet'],{
    ...probe,path,inspect:async()=>{calls++;return metadata('directory')},
  })
  assert.ok(calls <= 1600)
  assert.ok(Object.values(result).every(state=>state === 'unknown'))
})

test('临时目录的脚本只检查文件属性，全程不运行、不输出路径', async () => {
  await using temp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-check-tools-'))
  const windows = process.platform === 'win32'
  const bin = join(temp.path,'private dir')
  await mkdir(bin)
  const marker = join(temp.path,'executed')
  await writeFile(join(bin,windows ? 'npm.cmd' : 'npm'),windows ? '@echo ran > "'+marker+'"' : '#!/bin/sh\ntouch "'+marker+'"', {mode:0o755})
  const result = await detectProjectTools(['npm','node'],{path:bin,drive:bin.slice(0,2),windows,inspect:lstat})
  assert.deepEqual(result,{node:'missing',npm:'found'})
  assert.equal(existsSync(marker),false)
})
