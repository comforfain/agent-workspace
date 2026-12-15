import assert from 'node:assert/strict'
import test from 'node:test'
import { captureVisual, measureLayout } from '../server/visual-capture.ts'
import { visualPngRows } from '../server/visual-png.ts'
import type { PreviewSource } from '../shared/preview.ts'

// 此组单独运行，需要系统 Chrome 或 Edge。所有输入均为合成静态页面。
function page(html: string): PreviewSource {
  return {entry: 'index.html', slot: 'A', candidateId: 'sample', executionId: '1', snapshotHash: 's', images: {}, styles: {}, html}
}

const source = page(`<style>
  body{margin:0;background:#fff;color:#202020}
  h1{font-size:22px;line-height:1.4}
  label{display:block;height:50px}
  @media(max-width:480px){
    h1 span{display:block}
    p{font-size:11px;color:#aaa}
    label{position:absolute;top:566px}
    button{position:absolute;width:90px;left:325px}
  }
  </style>
  <h1>今日学习计<span>划。</span></h1>
  <p>今日进度</p>
  <button>添加</button>
  <label><input type="checkbox">完成数学练习</label>`)
const clean = page(`<h1>第二版</h1>
  <button>继续</button>
  <p style="font-size:12px;background:linear-gradient(white,black);color:#eee">不猜测渐变</p>
  <p hidden style="font-size:9px">不可见</p>
  <p style="opacity:0;font-size:9px">隐藏</p>
  <div style="position:absolute;top:530px;height:400px">可滚动区域</div>
  <label style="position:absolute;top:740px;font-size:11px"><input>下一屏</label>`)

test('真实浏览器按传入顺序返回首屏计数，发现单字标题、卡片截断、溢出、小字与低对比度', async () => {
  const signal = AbortSignal.timeout(30_000)
  const [mobile, other] = await measureLayout([source, clean], 'phone', signal)
  assert.deepEqual(mobile, {headings: 1, controls: 2, textLength: '今日学习计划。今日进度添加完成数学练习'.length, issues: [
    {kind: 'orphan', count: 1}, {kind: 'clipped', count: 1}, {kind: 'overflow', count: 1},
    {kind: 'small', count: 1}, {kind: 'contrast', count: 1},
  ]})
  assert.deepEqual(other, {headings: 1, controls: 1, textLength: '第二版继续不猜测渐变可滚动区域'.length, issues: []})
  const [desktop] = await measureLayout([source], 'desktop', signal)
  assert.deepEqual(desktop, {...mobile, issues: []})
})

test('手机首屏保留被截断的书目，忽略可滚动到的静态页脚文案和装饰', async () => {
  const books = (height: number) => page(`<style>
    body,ul{margin:0;padding:0;font:16px/20px sans-serif}
    li{height:40px;list-style:none}
    </style><div style="height:${height}px"></div>
    <ul><li>第一本</li><li>第二本</li><li>第三本</li></ul>
    <footer><span>✳</span><small>阅读愉快</small></footer>`)
  const [before, after] = await measureLayout([books(520), books(480)], 'phone', AbortSignal.timeout(30_000))
  assert.deepEqual(before.issues, [{kind: 'clipped', count: 1}])
  assert.deepEqual(after, {headings: 0, controls: 0, textLength: '第一本第二本第三本✳阅读愉快'.length, issues: []})
})

test('页脚内的功能、标题、提示和悬浮内容仍检查底边，普通文案仍检查横向溢出、小字和对比度', async () => {
  const style = `<style>
    body{margin:0;padding-top:600px;display:flex;background:white}
    *{margin:0;padding:0;font:16px/20px sans-serif;list-style:none}
    </style>`
  const important = page(`${style}
    <footer><button>改</button></footer><footer><h2>书</h2></footer>
    <footer><ul><li>单</li></ul></footer><footer><form><span>填</span></form></footer>
    <footer role="status">存</footer><footer><span aria-live="polite">好</span></footer>
    <footer style="position:fixed;top:600px;left:200px">固</footer>
    <div style="position:sticky;top:0"><footer>浮</footer></div>
    <div class="footer">文</div>`)
  const small = page(`${style}<footer style="margin-left:380px;font:11px/20px sans-serif;color:#aaa;white-space:nowrap">更多内容</footer>`)
  const [checks, text] = await measureLayout([important, small], 'phone', AbortSignal.timeout(30_000))
  assert.deepEqual(checks, {headings: 1, controls: 1, textLength: 9, issues: [{kind: 'clipped', count: 9}]})
  assert.deepEqual(text.issues, [{kind: 'overflow', count: 1}, {kind: 'small', count: 1}, {kind: 'contrast', count: 1}])
})

test('页脚文字实际无法滚动查看，或页脚还包含下一屏操作时保留截断检查', async () => {
  const style = '<style>body{margin:0;padding-top:600px;font:16px/20px sans-serif}</style>'
  const locked = page(`${style}<style>body{overflow:hidden}</style><footer>不可滚动</footer>`)
  const mixed = page(`${style}<footer><div>确认后提交</div><button>确认</button></footer>`)
  const samples = await measureLayout([locked, mixed], 'phone', AbortSignal.timeout(30_000))
  for (const sample of samples) assert.deepEqual(sample.issues, [{kind: 'clipped', count: 1}])
})

test('不能用页面数据伪造报告，隐藏全部内容会留下空白信号，无法加载时拒绝给结论', async () => {
  const signal = AbortSignal.timeout(30_000)
  const html = '<div hidden><output id="layout-samples">[]</output></div><script>parent.document.body.innerHTML=""</script>'
  const samples = await measureLayout([page(html)], 'phone', signal)
  assert.deepEqual(samples, [{headings: 0, controls: 0, textLength: 0, issues: []}])
  await assert.rejects(measureLayout([page('<script>1</script>')], 'phone', signal), {statusCode: 409})
})

test('离线排版检查后原有双版截图仍分别返回完整的手机首屏', async () => {
  const screens = await captureVisual([source, clean], 'phone', AbortSignal.timeout(30_000))
  assert.equal(screens.length, 2)
  assert.ok(!screens[0].equals(screens[1]))
  for (const screen of screens) assert.ok(visualPngRows(screen, 390, 610))
})
