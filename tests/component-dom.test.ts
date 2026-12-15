import assert from 'node:assert/strict'
import test from 'node:test'
import { getQuickJS, Scope } from 'quickjs-emscripten'
import { reactLibraries } from '../server/component-bundle.ts'
import { domRenderer, domSetup } from '../server/component-dom.ts'
import type { ComponentAction } from '../shared/preview.ts'

const engine = await getQuickJS()
const libraries = reactLibraries()

// 与预览工作线程使用相同的 React 客户端。测试组件及动作只交给 QuickJS。
function preview(app: string, ...actions: ComponentAction[]) {
  return Scope.withScope(scope => {
    const runtime = scope.manage(engine.newRuntime())
    runtime.setMemoryLimit(32 * 1024 * 1024)
    runtime.setMaxStackSize(512 * 1024)
    const deadline = performance.now() + 3000
    runtime.setInterruptHandler(() => performance.now() >= deadline)
    const context = scope.manage(runtime.newContext())
    const evaluate = (code: string) => scope.manage(context.unwrapResult(context.evalCode(code)))
    evaluate(domSetup)
    evaluate('const {React,ReactDOMClient,ReactDOM}=' + libraries + ';const h=React.createElement')
    const render = evaluate(domRenderer + '(React, ReactDOMClient, ReactDOM, ' + app + ')')
    return [null, ...actions].map(action => {
      const json = scope.manage(context.newString(JSON.stringify(action)))
      const html = scope.manage(context.unwrapResult(context.callFunction(render, context.undefined, json)))
      return context.getString(html)
    })
  })
}

const click = {type: 'click', id: 1} as const
test('React 客户端保留组件状态，按点击更新列表、样式和文本，不接受自填的操作标记', () => {
  const pages = preview(`function App() {
    const [count, setCount] = React.useState(0)
    React.useEffect(() => setCount(1), [])
    return h('section', {className:'demo', 'data-aw-click':'999'},
      h('button', {onClick: () => setCount(n => n + 1), style: {marginTop: count, '--scale': 2}}, 'Add'),
      h('button', {onClick: () => setCount(0), disabled: true}, 'Reset'),
      h('ul', null, Array.from({length: count}, (_, i) => h('li', {key:i}, count - i))))
  }`, click, click)
  assert.match(pages[0], /class="demo".*margin-top:1px;--scale:2.*data-aw-click="1"/)
  assert.equal(pages[0].match(/data-aw-click/g)?.length, 1)
  assert.match(pages[1], /<li>2<\/li><li>1<\/li>/)
  assert.match(pages[2], /margin-top:3px.*<li>3<\/li><li>2<\/li><li>1<\/li>/)
})

test('按当前处理器分配动作，支持事件捕获和冒泡，组件内样式保留 CSS 语义', () => {
  const [initial, updated] = preview(`function App() {
    const [count, setCount] = React.useState(0)
    return h('section', {onClickCapture: () => setCount(n => n + 1)},
      h('style', null, 'section>button { font-family: "Demo"; }'),
      h('button', {onClick: count ? undefined : () => setCount(n => n + 2)}, count))
  }`, {type:'click', id:2})
  assert.match(initial, /<section data-aw-click="1">.*section>button .*"Demo".*<button data-aw-click="2">/)
  assert.match(updated, /<button>3<\/button>/)
})

test('受控输入、复选框、多行文本和单选下拉框触发真实 onChange，输出转义后的属性和文本', () => {
  const pages = preview(`function App() {
    const [text, setText] = React.useState('hello')
    const [checked, setChecked] = React.useState(false)
    const [choice, setChoice] = React.useState('a')
    const edit = e => setText(e.target.value)
    return h('div', null,
      h('input', {value: text, onChange: edit}),
      h('input', {type:'checkbox', checked, onChange: e => setChecked(e.target.checked)}),
      h('textarea', {value: text, onChange: edit}),
      h('select', {value:choice, onChange:e => setChoice(e.target.value)},
        h('option', {value:'a'}, 'A'), h('option', {value:'b'}, 'B')),
      h('output', null, [text, checked, choice].join('-')))
  }`, {type:'change', id:1, value:'"<b>&'}, {type:'change', id:2, checked:true},
  {type:'change', id:3, value:'新内容'}, {type:'change', id:4, value:'b'})
  assert.match(pages[0], /<textarea data-aw-change="3">hello<\/textarea>/)
  assert.match(pages[1], /value="&quot;&lt;b&gt;&amp;".*<output>&quot;&lt;b&gt;&amp;-false-a/)
  assert.match(pages[2], /type="checkbox" checked="".*true-a/)
  assert.match(pages[3], /value="新内容".*新内容-true-a/)
  assert.match(pages[4], /<option value="b" selected="">B<\/option>.*新内容-true-b/)
})

test('拒绝错误目标、运行异常、直接写入 HTML 和过大输出', () => {
  assert.throws(() => preview(`() => h('input', {value: 's'})`, click), /操作已失效/)
  assert.throws(() => preview(`() => h('button', {onClick() { throw Error('bad click') }})`, click), /bad click/)
  assert.throws(() => preview(`() => { throw Error('bad render') }`), /bad render/)
  assert.throws(() => preview(`() => h('p', {dangerouslySetInnerHTML: {__html:'text'}})`), /直接写入 HTML/)
  assert.throws(() => preview(`() => h('div', null, 'x'.repeat(262144))`), /输出过长/)
})
