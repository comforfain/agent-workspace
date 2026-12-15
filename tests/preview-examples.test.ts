import assert from 'node:assert/strict'
import test from 'node:test'
import { ComponentSession } from '../server/component-session.ts'
import { interactiveExamples, previewExamples } from '../web/preview-examples.ts'

const taskTitles = (html: string) => Array.from(html.matchAll(/<strong>([^<]+)<\/strong>/g), match => match[1])

for (const { slot, name, html } of previewExamples) {
  test(name + '在隔离环境中切换任务、筛选、更新进度并重置', { timeout: 60_000 }, async () => {
    const example = interactiveExamples.find(item => item.slot === slot)
    assert.equal(example?.name, name)
    assert.ok(example)
    const session = new ComponentSession({
      entry: 'App.tsx', modules: { 'App.tsx': example.source }, imports: { 'App.tsx': {} }, styles: { 'app.css': example.css },
    })
    try {
      let frame = await session.render(0, null)
      async function click(label: string) {
        // 每次重新查找目标，任务换组后按钮的顺序会改变。
        const button = Array.from(frame.html.matchAll(/<button\b[^>]*data-aw-click="(\d+)"[^>]*>(.*?)<\/button>/gs))
          .find(match => match[2].includes(label))
        assert.ok(button, '找不到按钮 ' + label)
        frame = await session.render(frame.revision, { type: 'click', id: Number(button[1]) })
      }
      const titles = taskTitles(html)
      assert.equal(titles.length, 6)
      assert.deepEqual(taskTitles(frame.html), titles)
      assert.match(frame.html, /conic-gradient\([^)]* 50%/)
      await click(titles[0])
      assert.match(frame.html, /待办 <small>2<\/small>.*已完成 <small>4<\/small>/s)
      assert.match(frame.html, /conic-gradient\([^)]* 67%/)
      assert.match(frame.html, slot === 'A' ? /<b>4<\/b> \/ 6 项完成/ : /已完成 4 项 · 还剩 2 项.*67%/s)
      await click('已完成')
      assert.deepEqual(taskTitles(frame.html), [titles[0], ...titles.slice(3)])
      await click(titles[0])
      assert.deepEqual(taskTitles(frame.html), titles.slice(3))
      await click('待办')
      for (const title of titles.slice(0, 3)) await click(title)
      assert.match(frame.html, /今日任务已全部完成/)
      assert.match(frame.html, /conic-gradient\([^)]* 100%/)
      await click('重置')
      assert.deepEqual(taskTitles(frame.html), titles)
      assert.match(frame.html, /conic-gradient\([^)]* 50%/)
    } finally {
      await session.close()
    }
  })
}
