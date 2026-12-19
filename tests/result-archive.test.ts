import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {test} from 'node:test'
import {exportArchive} from '../server/export-archive.ts'
import {archiveUrl, readArchive} from '../web/result-archive.ts'

const data = exportArchive([{path:'changes.json',content:'{}'},{path:'files/test.txt',content:'测试文件'}])
const hash = createHash('sha256').update(data).digest('hex')
const zip = () => new Response(new Uint8Array(data),{headers:{'content-type':'application/zip'}})

test('本机归档通过校验后保留全部 ZIP 字节，路径使用归档编号',async()=>{
  const signal = new AbortController().signal
  let calls = 0
  const blob = await readArchive('task',hash,signal,async(url,options)=>{
    calls++
    assert.equal(url,'/api/tasks/task/pair/archive/'+hash)
    assert.equal(options?.signal,signal)
    assert.equal(options?.redirect,'error')
    return zip()
  })
  assert.equal(calls,1)
  assert.equal(blob.type,'application/zip')
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()),data)
})

test('缺失、格式错误或内容不匹配时中止下载，错误页不会作为 ZIP 保存',async()=>{
  const signal = new AbortController().signal
  for (const target of ['','..','.']) assert.equal(archiveUrl(target,hash),undefined)
  await assert.rejects(readArchive('t','?other',signal,async()=>assert.fail('不能发送')),/归档记录/)
  await assert.rejects(readArchive('t',hash,signal,async()=>new Response('missing',{status:404})),/找不到这版/)
  await assert.rejects(readArchive('t',hash,signal,async()=>new Response('错误页')),/ZIP/)
  await assert.rejects(readArchive('t','1'.repeat(64),signal,async()=>zip()),/内容.*不符/)
})

test('切换任务或读取中止后，迟到的归档不能继续下载',async()=>{
  const control = new AbortController()
  await assert.rejects(readArchive('t',hash,control.signal,async()=>{
    const response = zip()
    const read = response.arrayBuffer.bind(response)
    response.arrayBuffer = async()=>{const bytes = await read();control.abort();return bytes}
    return response
  }),{name:'AbortError'})
  await assert.rejects(readArchive('t',hash,control.signal,async()=>assert.fail('已取消')), {name:'AbortError'})
})
