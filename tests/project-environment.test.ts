import assert from 'node:assert/strict'
import {mkdir, mkdtempDisposable, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {projectEnvironment, type EnvironmentProbes} from '../server/project-environment.ts'
import {projectProfile} from '../server/project-profile.ts'
import {inspectTrialImage} from '../server/project-trial-docker.ts'
import type {ProjectFacts} from '../server/profile-reader.ts'

function part(dir = '.', extra: Partial<ProjectFacts> = {}): ProjectFacts {
  return {dir,files:[],python:[],hasNodeModules:false,hasVenv:false,...extra}
}
const allFound = async (names:readonly string[]) => Object.fromEntries(names.map(n => [n,'found' as const]))
const jobs = {runtime:'tasks',dir:'.'} as const
const taskFiles = part('.',{files:['tests/test_web_ui_races.js']})

test('只读预检只看本地镜像，检查选择结果与真正试用所需的系统及挂载条件', async () => {
  const image = 'sha256:' + 'f'.repeat(64)
  const list = 'python:3.12-slim ' + image
  const seen: string[][] = []
  const check = (lines:string,config:string) => inspectTrialImage(new AbortController().signal,async args => {
    seen.push(args)
    return args[1] === 'ls' ? lines : config
  },'win32')
  assert.equal(await check(list,'linux null'),'found')
  assert.deepEqual(seen.map(args => args.slice(0,2)),[['image','ls'],['image','inspect']])
  assert.equal(seen[1][2],image)
  assert.equal(await check(list,'linux {}'),'found')
  assert.equal(await check(list,'windows null'),'no-image')
  assert.equal(await check(list,'linux {"/tmp":{}}'),'no-image')
  assert.equal(await check('python:latest ' + image,'linux null'),'no-image')
  assert.equal(await check('python:3.12-slim bad','linux null'),'no-image')
  assert.ok(seen.every(args => args[0] === 'image' && ['ls','inspect'].includes(args[1])))
  const denied = async () => {throw Error('PRIVATE_PATH')}
  assert.equal(await inspectTrialImage(new AbortController().signal,denied,'win32'),'unavailable')
  assert.equal(await inspectTrialImage(new AbortController().signal,denied,'linux'),'unsupported')
  assert.equal(await inspectTrialImage(AbortSignal.abort(),denied,'win32'),'unknown')
})

test('电脑没有 Python 也可核对隔离试用条件，网页脚本检查独立于 Docker', async () => {
  const tools: EnvironmentProbes['tools'] = async () => ({python:'missing',py:'missing',python3:'missing'})
  const found = await projectEnvironment([jobs],[taskFiles],{tools,trialImage:async () => 'found'})
  assert.equal(found?.status,'attention')
  assert.deepEqual(found?.items.map(i => i.status),['found','attention','found'])
  assert.match(found!.items[0].detail,/方案完成后/)
  for (const state of ['no-image','unavailable','unsupported','unknown'] as const) {
    const env = await projectEnvironment([jobs],[taskFiles],{tools:allFound,trialImage:async () => state})
    assert.equal(env?.items[0].status,state === 'unknown' ? 'unknown' : 'attention')
    assert.match(env!.items[2].detail,/不用 Docker/)
    assert.doesNotMatch(JSON.stringify(env),/已通过|已运行|启动成功/)
  }
})

test('只对主目录中完整匹配的任务页查询镜像，重新检查不会沿用上次的工具状态', async () => {
  await using tmp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-environment-'))
  const root = tmp.path
  const api = join(root,'backend')
  let requests = 0
  const probes: EnvironmentProbes = {tools:allFound,trialImage:async () => ++requests === 1 ? 'found' : 'unavailable'}
  for (const base of [root,api]) {
    await mkdir(join(base,'dns_rule_engine'),{recursive:true})
    await writeFile(join(base,'main.py'),'# private')
    await writeFile(join(base,'dns_rule_engine','web.py'),'# private')
  }
  await writeFile(join(api,'dns_rule_engine','web_ui.html'),'private')
  const read = (skip: string[] = []) => projectProfile(root,skip,false,probes)
  await read()
  assert.equal(requests,0)
  await writeFile(join(root,'dns_rule_engine','web_ui.html'),'private')
  await read(['dns_rule_engine/web.py'])
  assert.equal(requests,0)
  const first = await read()
  assert.equal(first.environment?.items[0].status,'found')
  const second = await read()
  assert.equal(second.environment?.items[0].status,'attention')
  assert.deepEqual(first.advice,second.advice)
  assert.equal(requests,2)
  assert.doesNotMatch(JSON.stringify(second),/private|aw-environment-|runtime|manager/)
})

test('多组件按需探测一次，不从其他部分借用依赖目录，Java 包装脚本不要求全局工具', async () => {
  const manifest = {scripts:['dev'],dependencies:['react']}
  const plans = [{dir:'web',runtime:'node',manager:'pnpm'},{dir:'apps/ui',runtime:'node',manager:'pnpm'},
    {dir:'server',runtime:'mvn'},{dir:'service',runtime:'gradle'}] as const
  const facts = [part(),part('web',{manifest,hasNodeModules:true}),part('apps/ui',{manifest}),
    part('server',{files:['mvnw.cmd']}),part('service',{files:['gradlew.bat']})]
  const calls: string[][] = []
  const env = await projectEnvironment([...plans],facts,{
    tools:async names => {calls.push([...names]);return allFound(names)},
    trialImage:async () => {calls.push(['docker']);return 'unknown'},
  })
  assert.deepEqual(calls,[['node','pnpm','java']])
  assert.equal(env?.items[1].status,'found')
  assert.equal(env?.items[3].status,'attention')
  assert.match(env!.summary,/apps\/ui/)
  assert.doesNotMatch(JSON.stringify(env),/react/)
})

test('项目只有网页、说明文件或互相冲突的配置时，不探测无关工具', async () => {
  let probes = 0
  const probesDisabled: EnvironmentProbes = {
    tools:async () => {probes++;return {}},
    trialImage:async () => {probes++;return 'unknown'},
  }
  assert.equal(await projectEnvironment([],[],probesDisabled),undefined)
  const html = await projectEnvironment([{dir:'.',runtime:'html'}],[part()],probesDisabled)
  assert.match(html!.summary,/浏览器/)
  const conflict = await projectEnvironment([{dir:'.',runtime:'node'}],[part()],probesDisabled)
  assert.equal(conflict?.status,'unknown')
  assert.equal(probes,0)
})

test('别名或虚拟环境目录不证明可以直接运行，检测异常不回传系统路径', async () => {
  const alias = await projectEnvironment([jobs],[part()],{tools:async () => ({py:'found'}),trialImage:async () => 'found'})
  assert.equal(alias?.items[1].status,'unknown')
  const broken = async () => {throw Error('PRIVATE_PATH')}
  const unavailable = await projectEnvironment([jobs],[part('.',{hasVenv:true})],{tools:broken,trialImage:broken})
  assert.equal(unavailable?.status,'unknown')
  assert.doesNotMatch(JSON.stringify(unavailable),/PRIVATE_PATH/)
})

test('本机 Docker 无响应会停止等候，保留已查到的 Python 入口', {timeout:6000}, async () => {
  let stopped = false
  const env = await projectEnvironment([jobs],[part()],{tools:allFound,
    trialImage:signal => new Promise(() => {signal.addEventListener('abort',() => {stopped = true},{once:true})})})
  assert.equal(stopped,true)
  assert.deepEqual(env?.items.map(i=>i.status),['unknown','found'])
})
