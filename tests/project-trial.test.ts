import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import {registerProjectTrial, trialResult} from '../server/project-trial.ts'
import {createTrialArgs, selectImage, type TrialEvents} from '../server/project-trial-docker.ts'

const endpoint = '/api/tasks/task/project-trial'
const input = {candidateId:'c', taskId:'task', executionId:'e', mode:'competition', snapshotHash:'a'.repeat(64), confirmTrial:true}
const stats = {total_candidates:10, cache_hits:1, http_requests:0}
const result = (n:number) => ({stats, jobs:Array.from({length:n}, (_,i) => ({
  id:String(n-i).padStart(32,'0'), kind:'demo', status:'success', created_at:'2026-12-14T01:00:00Z', message:'完成', extra:'private'
}))})

test('只运行固定本地镜像、断网、只读和非特权用户，无挂载、外部端口或 shell', () => {
  const image = 'sha256:' + 'a'.repeat(64)
  assert.equal(selectImage('python:3.12-slim ' + image), image)
  for (const wrong of ['python:latest '+image, 'python:3.12-slim x', 'custom/python:3.12 '+image]) {
    assert.throws(() => selectImage(wrong), /Python/)
  }
  const args = createTrialArgs('aw-trial-id', image)
  for (const value of ['--pull=never','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
    '--no-healthcheck','--user=65534:65534','--pids-limit=32','--memory=256m','--rm','--cpus=1','/usr/bin/timeout']) {
    assert.ok(args.includes(value))
  }
  assert.ok(!args.some(arg => /^(-[vp]|--volume|--mount|--privileged|--publish|--env|--device|.*\/sh$)/.test(arg)))
  assert.ok(args.includes('/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777'))
  assert.ok(args.indexOf('--entrypoint=/usr/bin/env') < args.indexOf(image))
})

test('演示返回值拒绝外部调用、替换历史、重复 ID 和上传任务，仅保留展示字段', () => {
  const first = trialResult(result(1), [])
  assert.ok(!('extra' in first.jobs[0]))
  assert.throws(() => trialResult({...result(1),stats:{...stats, http_requests:1}}, []))
  assert.throws(() => trialResult({jobs:[], stats}, []))
  assert.throws(() => trialResult({...result(1),jobs:[{...result(1).jobs[0], kind:'upload'}]}, []))
  assert.throws(() => trialResult({jobs:[first.jobs[0],first.jobs[0]], stats}, first.jobs))
  assert.throws(() => trialResult({jobs:result(3).jobs.slice(0,2), stats}, first.jobs))
  assert.equal(trialResult(result(2), first.jobs).jobs.length,2)
})

test('先确认再准备，启动唯一实例，最多三次合成任务，停止完成后清空数据', async t => {
  const app = Fastify()
  const start = Promise.withResolvers<TrialEvents>()
  let requests = 0
  let prepared = 0
  let cleaned = false
  const trials = registerProjectTrial(app, async () => { prepared++; return {} }, async (_,signal,events) => {
    const done = Promise.withResolvers<void>()
    signal.addEventListener('abort', () => done.resolve())
    events.ready(() => { requests++ })
    start.resolve(events)
    await done.promise
    cleaned = true
  })
  t.after(async () => { await trials.close(); await app.close() })
  const post = (url:string, payload:object={}) => app.inject({method:'POST',url,payload})
  for (const bad of [{...input,confirmTrial:false}, {...input,taskId:'unrelated'}, {...input,mode:'other'},
    {...input,path:'unsafe'}, {...input,command:'arbitrary'}, {...input,snapshotHash:'invalid'}]) {
    assert.equal((await post(endpoint,bad)).statusCode,400)
  }
  assert.equal(prepared,0)
  const launched = await post(endpoint,input)
  assert.equal(launched.statusCode,202)
  const events = await start.promise
  const url = '/api/project-trial/' + launched.json().id
  assert.equal((await post(endpoint,input)).statusCode,409)
  assert.equal((await app.inject(url)).json().status,'running')
  assert.equal((await post(url + '/demo')).statusCode,409)
  for (let n=1;n<=3;n++) {
    assert.equal(requests,n)
    events.result(result(n))
    assert.equal((await app.inject(url)).json().jobs.length,n)
    assert.equal((await post(url+'/demo')).statusCode,n===3 ? 409 : 200)
  }
  assert.equal((await post(url+'/stop')).json().status,'stopped')
  assert.equal(cleaned,true)
  assert.deepEqual((await app.inject(url)).json().jobs,[])
  assert.equal((await post(url+'/stop')).json().status,'stopped')
  assert.equal((await app.inject(url+'-unknown')).statusCode,404)
})

test('在准备期间停止，不允许迟到的文件启动容器。服务关闭也等待清理', async () => {
  const app = Fastify()
  const files = Promise.withResolvers<Record<string,string>>()
  let started = false
  const trials = registerProjectTrial(app, () => files.promise, async () => { started = true })
  assert.equal(trials.busy, false)
  const id = (await app.inject({method:'POST',url:endpoint,payload:input})).json().id
  assert.equal(trials.busy, true)
  const stopping = trials.close()
  assert.equal(trials.busy, true)
  assert.equal((await app.inject('/api/project-trial/'+id)).json().status, 'stopping')
  files.resolve({})
  await stopping
  assert.equal(trials.busy, false)
  assert.equal(started,false)
  assert.equal((await app.inject('/api/project-trial/'+id)).json().status,'stopped')
  await app.close()
})
