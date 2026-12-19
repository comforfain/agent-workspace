import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {CopyVersions,CopyVersion} from '../shared/project-copies.ts'
import {loadComponent} from './render-component.ts'

const {VersionPanel,RestoreReview,downloadZip} =
  await loadComponent<typeof import('../web/copy-versions.tsx')>('web/copy-versions.tsx')
const baseCommit = 'a'.repeat(40)
const version:CopyVersion = {hash:'f'.repeat(64),source:'archive',label:'本机归档',files:3,bytes:120}
const draft:NonNullable<CopyVersions['draft']> = {hash:version.hash,bytes:120,files:[
  {path:'a & b.txt',status:'added'},{path:'book.css',status:'modified'},{path:'old.txt',status:'deleted'},
]}
const unused = ():never=>assert.fail('展示版本不能隐式写入或下载')
function render(data:Partial<CopyVersions>,queued=false) {
  return renderToStaticMarkup(createElement(VersionPanel,{
    data:{baseCommit,missing:false,versions:[],...data},busy:false,queued,archive:unused,download:unused,select:unused,
  }))
}

test('缺失时区分仅初始文件、可恢复快照与受阻，受阻仍保留下载入口',()=>{
  const base = render({missing:true})
  assert.match(base,/无法找回未保存的改动.*仅重建初始版本/)
  assert.doesNotMatch(base,/确认重建|确认恢复|核对这版|保存归档/)
  assert.match(render({missing:true,versions:[version]}),/下载 ZIP.*核对这版.*仅重建初始版本/)
  const blocked = render({missing:true,versions:[version],blocked:'原分支已经变化',warning:'历史不可用'})
  assert.match(blocked,/历史不可用.*原分支已经变化.*下载 ZIP/)
  assert.doesNotMatch(blocked,/核对这版|重建初始版本|保存归档/)
})

test('归档明确列出增删改、显示范围，已归档不重复保存，排队中不能写入',()=>{
  const html = render({draft})
  assert.match(html,/含 1 项删除.*新增.*a &amp; b.txt.*修改.*book.css.*删除.*old.txt.*归档未加密.*确认保存归档/)
  assert.match(render({draft},true),/disabled="">确认保存归档/)
  assert.doesNotMatch(render({draft,versions:[version]}),/确认保存归档|核对这版|重建初始/)
  assert.match(render({draft,versions:[{...version,source:'history'}]}),/确认保存归档.*下载 ZIP/)
})

test('恢复的两条路径都要求单独确认，选择初始版本不会暗示找回改动',()=>{
  const props = {back:unused,confirm:unused,blocked:false}
  const base = renderToStaticMarkup(createElement(RestoreReview,{...props,review:{source:'base',hash:baseCommit}}))
  assert.match(base,/不会带回后续改动.*type="checkbox".*disabled="">确认重建初始副本/)
  const selected = renderToStaticMarkup(createElement(RestoreReview,{...props,review:{...version,changes:draft}}))
  assert.match(selected,/本机归档.*含 1 项删除.*old.txt.*在新副本中.*type="checkbox".*disabled="">确认恢复这版/)
  assert.doesNotMatch(base+selected,/checked=""/)
})

const copies = '/projects/demo/copies'
const target = {path:'demo',taskId:'task',key:'A',source:version.source,hash:version.hash}
const zip = (type='application/zip')=>new Response(new Uint8Array([80,75,3,4]),{headers:{'Content-Type':type}})

test('副本下载禁止跳转，接受带参数和大小写差异的 ZIP 类型，文件名沿用快照编号',async t=>{
  const signal = new AbortController().signal
  const original = Object.getOwnPropertyDescriptor(globalThis,'document')
  const link = {href:'',download:'',click:t.mock.fn()}
  Object.defineProperty(globalThis,'document',{configurable:true,value:{createElement:()=>link}})
  t.after(()=>{
    if (original) Object.defineProperty(globalThis,'document',original)
    else Reflect.deleteProperty(globalThis,'document')
  })
  t.mock.timers.enable({apis:['setTimeout']})
  const save = t.mock.method(URL,'createObjectURL',()=>'blob:copy')
  const release = t.mock.method(URL,'revokeObjectURL',()=>{})
  const request = t.mock.method(globalThis,'fetch',async (url:string,options:RequestInit)=>{
    assert.equal(url,'/api'+copies+'/download')
    assert.equal(options.method,'POST')
    assert.equal(options.redirect,'error')
    assert.equal(options.signal,signal)
    assert.deepEqual(JSON.parse(String(options.body)),target)
    return zip('Application/ZIP ; version=1')
  })
  await downloadZip(copies,target,version.hash,signal)
  assert.equal(request.mock.callCount(),1)
  assert.equal(link.click.mock.callCount(),1)
  assert.equal(link.download,'copy-changes-'+version.hash.slice(0,12)+'.zip')
  assert.equal(link.href,'blob:copy')
  const file = save.mock.calls[0].arguments[0]
  assert.ok(file instanceof Blob)
  assert.deepEqual([...await file.bytes()],[80,75,3,4])
  t.mock.timers.tick(30_000)
  assert.deepEqual(release.mock.calls[0].arguments,['blob:copy'])
})

test('副本下载拒绝类型前缀冒充、错误页和空内容，保留服务端的版本冲突说明',async t=>{
  const load = ()=>downloadZip(copies,target,version.hash,new AbortController().signal)
  const request = t.mock.method(globalThis,'fetch',async()=>Response.json({error:{message:'这版已变更'}},{status:409}))
  await assert.rejects(load(),/这版已变更/)
  for (const response of [zip('application/zipx'),zip('text/html'),new Response(new Uint8Array([1]))]) {
    request.mock.mockImplementation(async()=>response)
    await assert.rejects(load(),/未收到归档文件/)
  }
  request.mock.mockImplementation(async()=>new Response(null,{headers:{'Content-Type':'application/zip'}}))
  await assert.rejects(load(),/归档文件为空/)
})

test('关闭副本弹窗后不再请求，迟到的响应和正文都不会触发下载',async t=>{
  const load = (controller:AbortController)=>downloadZip(copies,target,version.hash,controller.signal)
  const before = new AbortController()
  before.abort()
  const waiting = new AbortController()
  const late = zip()
  const request = t.mock.method(globalThis,'fetch',async()=>{waiting.abort();return late})
  await assert.rejects(load(before),{name:'AbortError'})
  assert.equal(request.mock.callCount(),0)
  await assert.rejects(load(waiting),{name:'AbortError'})
  assert.equal(late.bodyUsed,false)
  const reading = new AbortController()
  const response = zip()
  const blob = response.blob.bind(response)
  response.blob = async()=>{const file = await blob();reading.abort();return file}
  request.mock.mockImplementation(async()=>response)
  await assert.rejects(load(reading),{name:'AbortError'})
  assert.equal(request.mock.callCount(),2)
})
