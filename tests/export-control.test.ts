import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {loadComponent} from './render-component.ts'

const {ExportControl, downloadExport, prepareExport, ExportProgress} = await loadComponent<typeof import('../web/export-control.tsx')>('web/export-control.tsx')
const props = {
  path: '/tasks/abc/preview/versions', competitionId: 'round', version: 'v2', revision: 4,
  baseId: 'iteration-1', name: '优化 1', title: '阅读计划', disabled: false,
}

test('导出入口默认折叠，标明采纳范围、格式差别及离线和分享注意事项', () => {
  const html = renderToStaticMarkup(createElement(ExportControl, props))
  assert.match(html, /aria-expanded="false".*导出成品.*只导出已采纳的优化 1，不改项目，不调用模型/)
  assert.match(html, /导出成品.*HTML.*ZIP.*只导出已采纳的优化 1/)
  assert.match(html, /不含试用时填写的内容/)
  assert.match(html, /hidden="".*独立网页 HTML.*直接用浏览器打开.*网页和源码 ZIP.*解压后打开 index\.html/)
  assert.match(html, /离线.*支持保存.*原浏览器记录进度.*备份.*含源码.*检查敏感信息/)
  assert.doesNotMatch(html, /<(?:a |iframe|script)|iteration-1|阅读计划/)
  const locked = renderToStaticMarkup(createElement(ExportControl, {...props, disabled: true}))
  assert.doesNotMatch(locked, /<button(?![^>]*disabled)/)
})

test('导出准备时可以取消，版本冲突后可重新核对，不声称下载已经成功', () => {
  const controls = {cancel: () => assert.fail(), recheck: () => assert.fail()}
  const pending = renderToStaticMarkup(createElement(ExportProgress, {...controls,pending:'zip'}))
  assert.match(pending, /正在准备 ZIP.*取消下载/)
  const conflict = renderToStaticMarkup(createElement(ExportProgress, {...controls,notice:{text:'版本已变',error:true,conflict:true}}))
  assert.match(conflict, /role="alert".*版本已变.*重新核对版本/)
  assert.doesNotMatch(conflict, /下载成功|取消下载/)
})

test('同一版临时锁定时保留取消提示，切换任务、快照、采纳对象或版本号时重置', () => {
  const key = ExportControl(props).key
  assert.equal(ExportControl({...props,disabled:true}).key,key)
  for (const change of [{path:'/tasks/other/preview/versions'},{competitionId:'other'},{version:'v3'},{revision:5},{baseId:'other'}]) {
    assert.notEqual(ExportControl({...props,...change}).key,key)
  }
})

test('导出 30 秒超时或主动取消时释放等待，迟到的文件不会触发下载，也不会重发', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const slow = Promise.withResolvers<Response>()
  const request = t.mock.method(globalThis, 'fetch', () => slow.promise)
  const link = t.mock.method(URL, 'createObjectURL', () => 'blob:late')
  const controller = new AbortController()
  const first = prepareExport(props,'html',controller)
  t.mock.timers.tick(29_999)
  assert.equal(controller.signal.aborted,false)
  t.mock.timers.tick(1)
  assert.equal(controller.signal.aborted,true)
  assert.match((await first).text,/超时.*重新选择/)
  const cancelled = new AbortController()
  const second = prepareExport(props,'html',cancelled)
  cancelled.abort()
  assert.match((await second).text,/已取消/)
  const response = new Response('迟到',{headers:{'Content-Type':'text/html'}})
  const blob = t.mock.method(response,'blob',async () => new Blob(['old']))
  slow.resolve(response)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(blob.mock.callCount(),0)
  assert.equal(link.mock.callCount(),0)
  assert.equal(request.mock.callCount(),2)
})

test('导出响应正文卡住时也能取消，409 保留原因并提示核对版本', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const bytes = Promise.withResolvers<Blob>()
  const response = new Response('zip',{headers:{'Content-Type':'application/zip'}})
  const reading = t.mock.method(response,'blob',()=>bytes.promise)
  const request = t.mock.method(globalThis, 'fetch', async () => response)
  const controller = new AbortController()
  const pending = prepareExport(props,'zip',controller)
  await Promise.resolve()
  assert.equal(reading.mock.callCount(),1)
  t.mock.timers.tick(30_000)
  assert.equal(controller.signal.aborted,true)
  assert.match((await pending).text,/超时/)
  bytes.resolve(new Blob(['迟到']))
  request.mock.mockImplementation(async () => Response.json({message:'采纳版已更新'},{status:409}))
  const stale = await prepareExport(props,'html',new AbortController())
  assert.equal(stale.conflict,true)
  assert.equal(stale.error,true)
  assert.match(stale.text,/采纳版已更新/)
  assert.equal(request.mock.callCount(),2)
})

test('两种下载只发送采纳标识及格式，按二进制交给浏览器，文件名可读且不会保留路径或伪扩展名', async t => {
  const signal = new AbortController().signal
  const downloads: string[] = []
  const files: Blob[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {configurable: true, value: {
    createElement(tag: string) {
      assert.equal(tag, 'a')
      return {download: '', href: '', click() {
        assert.equal(this.href, 'blob:' + files.length)
        downloads.push(this.download)
      }}
    },
  }})
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  t.mock.timers.enable({apis: ['setTimeout']})
  t.mock.method(URL, 'createObjectURL', (file: Blob) => 'blob:' + files.push(file))
  const release = t.mock.method(URL, 'revokeObjectURL', () => {})
  const requests = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, '/api/tasks/abc/preview/versions/export')
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.equal(options.signal, signal)
    assert.deepEqual(options.headers, {'Content-Type': 'application/json'})
    const format = downloads.length ? 'zip' : 'html'
    assert.deepEqual(JSON.parse(String(options.body)), {
      competitionId: 'round', expectedVersion: 'v2', revision: 4, baseId: 'iteration-1', format,
    })
    return format === 'html'
      ? new Response('<script>示例</script>', {headers: {'Content-Type': 'text/html; charset=utf-8'}})
      : new Response(new Uint8Array([80, 75, 0, 255]), {headers: {'Content-Type': 'application/zip'}})
  })
  await downloadExport(props, 'html', signal)
  await downloadExport({...props, title: '../\\目录: "计划"\u202e.exe', name: '方案 / B'}, 'zip', signal)
  assert.equal(requests.mock.callCount(), 2)
  assert.deepEqual(downloads, ['阅读计划-优化 1.html', '目录 计划 exe-方案 B.zip'])
  assert.ok(files.every(file => file.type === 'application/octet-stream'))
  assert.equal(await files[0].text(), '<script>示例</script>')
  assert.deepEqual([...await files[1].bytes()], [80, 75, 0, 255])
  assert.equal(release.mock.callCount(), 0)
  t.mock.timers.tick(1000)
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [['blob:1'], ['blob:2']])
})

test('版本冲突显示服务端原因，非预期格式和空内容无法下载', async t => {
  const signal = new AbortController().signal
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({error: {message: '请重新采纳'}}, {status: 409}))
  await assert.rejects(downloadExport(props, 'html', signal), /请重新采纳/)
  request.mock.mockImplementation(async () => new Response('error', {status: 500}))
  await assert.rejects(downloadExport(props, 'zip', signal), /500/)
  request.mock.mockImplementation(async () => new Response('<html/>', {headers: {'Content-Type': 'text/html'}}))
  await assert.rejects(downloadExport(props, 'zip', signal), /文件格式不符/)
  request.mock.mockImplementation(async () => new Response('', {headers: {'Content-Type': 'text/html'}}))
  await assert.rejects(downloadExport(props, 'html', signal), /文件为空/)
})

test('禁用或已取消时不发送请求，读取期间取消的响应不会触发下载', async t => {
  const controller = new AbortController()
  const response = new Response('old', {headers: {'Content-Type': 'text/html'}})
  t.mock.method(response, 'blob', async () => {
    controller.abort()
    return new Blob(['old'])
  })
  const request = t.mock.method(globalThis, 'fetch', async () => response)
  await downloadExport({...props, disabled: true}, 'html', controller.signal)
  await downloadExport(props, 'html', AbortSignal.abort())
  assert.equal(request.mock.callCount(), 0)
  await downloadExport(props, 'html', controller.signal)
  assert.equal(request.mock.callCount(), 1)
  assert.ok(controller.signal.aborted)
})
