import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {loadComponent} from './render-component.ts'

const {ExportControl, downloadExport} = await loadComponent<typeof import('../web/export-control.tsx')>('web/export-control.tsx')
const props = {
  path: '/tasks/abc/preview/versions', competitionId: 'round', version: 'v2', revision: 4,
  baseId: 'iteration-1', name: '优化 1', title: '阅读计划', disabled: false,
}

test('导出入口默认折叠，标明采纳范围、格式差别及离线和分享注意事项', () => {
  const html = renderToStaticMarkup(createElement(ExportControl, props))
  assert.match(html, /aria-expanded="false".*导出成品.*只导出已采纳的优化 1，不改项目，不调用模型/)
  assert.match(html, /hidden="".*独立网页 HTML.*直接用浏览器打开.*网页和源码 ZIP.*解压后打开 index\.html/)
  assert.match(html, /离线.*支持保存.*原浏览器记录进度.*备份.*含源码.*检查敏感信息/)
  assert.doesNotMatch(html, /<(?:a |iframe|script)|iteration-1|阅读计划/)
  const locked = renderToStaticMarkup(createElement(ExportControl, {...props, disabled: true}))
  assert.doesNotMatch(locked, /<button(?![^>]*disabled)/)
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
