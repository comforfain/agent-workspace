import assert from 'node:assert/strict'
import test from 'node:test'
import { captureVisual, measureLayout, visualDocument } from '../server/visual-capture.ts'
import type { PreviewSource } from '../shared/preview.ts'

const page: PreviewSource = {
  slot: 'A', candidateId: 'secret-candidate', executionId: 'secret-execution', componentId: 'secret-component',
  snapshotHash: 'secret-snapshot', entry: 'preview.html', styles: {}, images: {},
  html: '<h1>练习</h1></script><script>window.alert(1)</script><output id="layout-samples">[]</output>',
}

test('排版只测一至两版，截图仍限两至三版，取消时不启动浏览器', async () => {
  const signal = new AbortController().signal
  for (const pages of [[], [page, page, page]]) {
    await assert.rejects(measureLayout(pages, 'phone', signal), {statusCode: 409})
  }
  await assert.rejects(captureVisual([page], 'phone', signal), {statusCode: 409})
  await assert.rejects(measureLayout([page], 'phone', AbortSignal.abort()), {name: 'AbortError'})
})

test('离线测量文档沿用隔离和 nonce，页面数据无法闭合脚本或冒充测量结果', async () => {
  const html = await visualDocument([page], 'phone', true)
  const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1]
  assert.ok(nonce && html.includes('<script nonce="' + nonce + '">'))
  assert.match(html, /default-src 'none'/)
  assert.match(html, /base-uri 'none'; form-action 'none'; object-src 'none'/)
  assert.match(html, /<body data-measure>/)
  assert.match(html, /width:390px;height:610px/)
  assert.match(html, /allow-same-origin/)
  assert.doesNotMatch(html, /allow-scripts|secret-|<output id="layout-samples">/)
  assert.equal(html.match(/<\/script>/g)?.length, 2)
  const data = html.match(/<script id="sources" type="application\/json">([^<]*)<\/script>/)?.[1]
  assert.ok(data)
  assert.deepEqual(JSON.parse(data), [{entry: page.entry, html: page.html, styles: {}, images: {}}])
  assert.doesNotMatch(await visualDocument([page, page], 'desktop'), /<body data-measure>/)
})
