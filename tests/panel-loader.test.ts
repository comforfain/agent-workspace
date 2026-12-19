import assert from 'node:assert/strict'
import test from 'node:test'
import {panelLoader} from '../web/panel-loader.ts'

test('预加载与打开面板共用一次请求，成功后切回面板直接使用缓存', async () => {
  let reads = 0
  const panel = () => '任务详情'
  const loader = panelLoader(async () => { reads++; return panel })
  assert.equal(loader.current(), undefined)
  loader.preload()
  const first = loader.read()
  assert.equal(first, loader.read())
  assert.equal(await first, panel)
  assert.equal(loader.current(), panel)
  assert.equal(await loader.read(), panel)
  assert.equal(reads, 1)
})

test('预加载失败不保留失败结果，下一次打开可以重试', async () => {
  let reads = 0
  const loader = panelLoader(async () => {
    if (++reads === 1) throw new Error('暂时断开')
    return '网页预览'
  })
  loader.preload()
  await assert.rejects(loader.read(), /暂时断开/)
  assert.equal(loader.current(), undefined)
  assert.equal(await loader.read(), '网页预览')
  assert.equal(reads, 2)
})

test('加载函数同步抛错时也能恢复', async () => {
  let ready = false
  const loader = panelLoader(() => {
    if (!ready) throw new Error('加载中断')
    return Promise.resolve('示例预览')
  })
  await assert.rejects(loader.read(), /加载中断/)
  ready = true
  assert.equal(await loader.read(), '示例预览')
})
