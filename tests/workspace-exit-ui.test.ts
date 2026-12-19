import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {loadComponent} from './render-component.ts'

const ui = await loadComponent<typeof import('../web/workspace-exit.tsx')>('web/workspace-exit.tsx')
const unexpected = () => assert.fail('显示入口、确认提示或退出结果不会自动退出')

test('只有服务支持退出时才显示入口，确认框会说明影响，默认先聚焦取消', () => {
  const render = (available?:boolean) => renderToStaticMarkup(createElement(ui.ExitButton, {
    available, disabled:false, open:unexpected,
  }))
  assert.equal(render(), '')
  assert.equal(render(false), '')
  assert.match(render(true), /aria-label="退出工作台".*aria-haspopup="dialog"/)
  const dialog = renderToStaticMarkup(createElement(ui.ExitDialog, {close:unexpected, exited:unexpected}))
  assert.match(dialog, /本机.*其他.*标签页.*已保存.*保留.*先复制保存.*取消.*确认退出/)
  assert.doesNotMatch(dialog, /type="submit"/)
})

test('退出只提交一次确认，服务忙时保留原因，不自动重试或把失败误报为成功', async () => {
  const calls:unknown[] = []
  await ui.requestWorkspaceExit(async (path, body) => {
    calls.push([path,body])
    return {ok:true}
  })
  assert.deepEqual(calls, [['/workspace/exit',{confirm:true}]])
  let attempts = 0
  await assert.rejects(ui.requestWorkspaceExit(async () => {
    attempts++
    throw Error('任务正在执行，请稍后再退出。')
  }), /任务正在执行/)
  assert.equal(attempts,1)
  await assert.rejects(ui.requestWorkspaceExit(async () => ({ok:false})),/无法确认/)
})

test('其他标签页退出后也能复制未发出的文字，不重复当前草稿，不把文本当网页执行', () => {
  const texts = ui.collectExitText({first:'第一份',other:'另一份',empty:' '},
    [{value:'  <script>文本</script>'}, {value:'第一份'}])
  assert.deepEqual(texts,['  <script>文本</script>','第一份','另一份'])
  const render = (texts:string[]) => renderToStaticMarkup(createElement(ui.ExitedWorkspace,{texts}))
  assert.match(render(texts), /工作台已退出.*重新启动工作台.*刷新.*复制保存.*&lt;script&gt;.*另一份/)
  assert.doesNotMatch(render(texts), /<script>|重试|连接失败/)
  assert.doesNotMatch(render([]), /textarea|输入框/)
})
