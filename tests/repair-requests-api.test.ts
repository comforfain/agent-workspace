import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {resolve} from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'
import {repairRequests} from '../server/repair-requests.ts'
import {Store} from '../server/store.ts'

test('同号提交只创建一次，失败后能重试，缺失或被替换的来源不能认领原回执', async t => {
  const store = new Store(':memory:')
  const app = Fastify()
  t.after(async () => { await app.close(); store.close() })
  const project = store.addProject(resolve('repair-fixture'))
  const requestId = randomUUID()
  const target = {taskId:randomUUID(),candidateId:randomUUID(),executionId:randomUUID(),
    mode:'competition' as const,snapshotHash:'c'.repeat(64)}
  const original = {target,choice:'A',evidence:'a'.repeat(64)}
  let link:typeof original|undefined = original
  let attempts = 0
  let changes = 0
  const start = Promise.withResolvers<void>()
  const wait = Promise.withResolvers<void>()
  const submit = repairRequests('continue',{store,onChange:()=>changes++},()=>link)
  app.post<{Body:{feedback:string}}>('/test',async (req,reply) => {
    const {feedback} = req.body
    return submit(reply,project.id,requestId,{target,feedback},async save => {
      attempts++
      if (attempts===1) throw new Error('模拟校验中断')
      start.resolve()
      await wait.promise
      return save({id:randomUUID(),title:'接着改',goal:feedback,acceptance:'试用通过',
        branch:'main',baseCommit:'f'.repeat(40),link:original})
    })
  })
  const post = async (feedback='请保留筛选条件') => app.inject({method:'POST',url:'/test',payload:{feedback}})
  assert.equal((await post()).statusCode,500)
  assert.equal(store.tasks.list(project.id).length,0)
  const first = post()
  await start.promise
  try {
    assert.equal((await post('另一个要求')).statusCode,409)
    assert.equal(attempts,2)
  } finally { wait.resolve() }
  const created = await first
  assert.equal(created.statusCode,201)
  const retry = await post('  请保留筛选条件 ')
  assert.equal(retry.statusCode,200)
  assert.deepEqual(retry.json(),created.json())
  link = undefined
  assert.equal((await post()).statusCode,409)
  link = {...original,choice:'B'}
  assert.equal((await post()).statusCode,409)
  link = original
  assert.deepEqual((await post()).json(),created.json())
  assert.equal(changes,1)
  assert.equal(attempts,2)
  assert.equal(store.tasks.list(project.id).length,1)
})
