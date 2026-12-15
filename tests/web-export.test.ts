import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import type { ComponentSource } from '../server/component-source.ts'
import { exportWeb } from '../server/web-export.ts'

const component: ComponentSource = {
  entry: 'Preview.tsx',
  modules: {
    'Preview.tsx': 'import {useState} from "react";import {n} from "./initial";import "./page.css";' +
      'export default function App(){const [count,set]=useState(n);return <button onClick={()=>set(count+1)}>计数 {count}</button>}',
    'initial.ts': 'export const n=3',
  },
  imports: {'Preview.tsx': {'./initial': 'initial.ts', './page.css': 'page.css'}, 'initial.ts': {}},
  styles: {'page.css': 'button{color:green}'},
}

function pageData(html: string): Record<string, string> {
  return JSON.parse(html.split('type="application/json">')[1].split('</script>')[0])
}

function offlineWorker(worker: string) {
  // 使用真正交付的固定 Worker，候选代码仍只能作为数据传给 QuickJS。
  return new Worker(`
    const {parentPort} = require('node:worker_threads')
    globalThis.self = globalThis
    globalThis.WorkerGlobalScope = true
    globalThis.fetch = () => { throw Error('离线运行时不应请求网络') }
    globalThis.postMessage = value => parentPort.postMessage(value)
    parentPort.on('message', data => self.onmessage({data}));
  ` + worker, {eval: true, execArgv: []})
}

async function send(runner: Worker, message: unknown) {
  const result = once(runner, 'message')
  runner.postMessage(message)
  const [response] = await result
  return response
}

async function render(runner: Worker, message: unknown) {
  const response = await send(runner, message)
  assert.equal(typeof response.html, 'string', response.error)
  return response as {html: string; progress: string | null}
}

test('离线运行库从包内启动，可连续交互，不需要网络或工作台接口', {timeout: 30000}, async () => {
  const html = (await exportWeb(component, 'html', [])).toString()
  const {worker, ...data} = pageData(html)
  await using runner = offlineWorker(worker)
  for (const value of [3, 4, 5]) {
    const response = await render(runner, value === 3 ? data : {type: 'click', id: 1})
    assert.equal(response.html, '<button data-aw-click="1">计数 ' + value + '</button>')
  }
  assert.equal(data.css, component.styles['page.css'])
  assert.match(data.licenses, /QuickJS Javascript Engine/)
  const zip = await exportWeb(component, 'zip', [])
  for (const text of ['index.html', html, 'source/initial.ts', 'source/page.css', 'source/Preview.tsx',
    component.modules['initial.ts'], component.modules['Preview.tsx'], 'LICENSES.txt']) {
    assert.ok(zip.includes(Buffer.from(text)))
  }
})

async function exportApp(code: string) {
  const source: ComponentSource = {
    entry: 'Preview.tsx', modules: {'Preview.tsx': code}, imports: {'Preview.tsx': {}}, styles: {},
  }
  return pageData((await exportWeb(source, 'html', [])).toString())
}

test('清单输入、新增、筛选并勾选后，新 Worker 首帧恢复进度且仍可操作', {timeout: 30000}, async () => {
  const {worker, ...data} = await exportApp(`
    import {useState} from 'react'
    export default function App() {
      const [items, setItems] = useState(() => [{name: '原有项', done: false}])
      const [draft, setDraft] = useState('')
      const [filter, setFilter] = useState('全部')
      return <main>
        <input value={draft} onChange={e => setDraft(e.target.value)}/>
        <button onClick={() => {setItems([...items, {name: draft, done: false}]); setDraft('')}}>新增</button>
        <button onClick={() => setFilter(filter === '全部' ? '新增项' : '全部')}>{filter}</button>
        {items.filter(item => filter === '全部' || item.name === filter).map(item =>
          <label key={item.name}><input type="checkbox" checked={item.done}
            onChange={e => setItems(items.map(row => row === item ? {...row, done: e.target.checked} : row))}/>
            {item.name}</label>)}
      </main>
    }
  `)
  let saved
  {
    await using runner = offlineWorker(worker)
    await render(runner, data)
    const typed = await render(runner, {type: 'change', id: 1, value: '新增项'})
    assert.match(typed.html, /value="新增项"/)
    const added = await render(runner, {type: 'click', id: 2})
    assert.match(added.html, /原有项<\/label>.*新增项<\/label>/)
    const filtered = await render(runner, {type: 'click', id: 3})
    assert.doesNotMatch(filtered.html, /原有项/)
    saved = await render(runner, {type: 'change', id: 4, checked: true})
    assert.match(saved.html, /checked="".*新增项<\/label>/)
    assert.ok(saved.progress)
    const state = JSON.parse(saved.progress)
    assert.ok(Array.isArray(state) && state.length > 0)
  }
  await using reopened = offlineWorker(worker)
  const restored = await render(reopened, {...data, progress: saved.progress})
  assert.equal(restored.html, saved.html)
  const all = await render(reopened, {type: 'click', id: 3})
  assert.match(all.html, /原有项<\/label>.*checked="".*新增项<\/label>/)
  const updated = await render(reopened, {type: 'change', id: 5, checked: false})
  assert.doesNotMatch(updated.html, /checked=/)
  assert.ok(updated.progress && updated.progress !== saved.progress)
})

test('根组件混用 useState 和 useReducer，恢复时跳过初始化并继续分派动作', {timeout: 30000}, async () => {
  const {worker, ...data} = await exportApp(`
    import {useState, useReducer} from 'react'
    export default function App() {
      const [step] = useState(2)
      const [state, dispatch] = useReducer((s, delta) => ({count: s.count + delta}), 1, n => ({count: n + 1}))
      return <button onClick={() => dispatch(step)}>{state.count}</button>
    }
  `)
  const click = {type: 'click', id: 1}
  let saved
  {
    await using runner = offlineWorker(worker)
    assert.match((await render(runner, data)).html, />2<\/button>/)
    saved = await render(runner, click)
    assert.match(saved.html, />4<\/button>/)
    assert.ok(saved.progress)
  }
  await using reopened = offlineWorker(worker)
  assert.equal((await render(reopened, {...data, progress: saved.progress})).html, saved.html)
  assert.match((await render(reopened, click)).html, />6<\/button>/)
})

test('有非 JSON 值或有状态子组件时仍可交互，不写入部分进度', {timeout: 30000}, async () => {
  for (const [hook, child] of [
    ['useState({when: new Date(0)})', ''],
    ['useState(NaN)', ''],
    ['', '<Child/>'],
  ]) {
    const {worker, ...data} = await exportApp(`
      import {useState} from 'react'
      function Child() { const [text] = useState('子项'); return <span>{text}</span> }
      export default function App() {
        const [count, setCount] = useState(0)
        ${hook}
        return <button onClick={() => setCount(count + 1)}>{count}${child}</button>
      }
    `)
    await using runner = offlineWorker(worker)
    assert.equal((await render(runner, data)).progress, null, hook || child)
    const updated = await render(runner, {type: 'click', id: 1})
    assert.match(updated.html, />1</)
    assert.equal(updated.progress, null, hook || child)
  }
})

test('离线 Worker 拒绝损坏、非数组、空数组和 Hook 数量不符的进度', {timeout: 30000}, async () => {
  const {worker, ...data} = pageData((await exportWeb(component, 'html', [])).toString())
  for (const progress of ['[', '{}', '[]', '[4,5]']) {
    await using runner = offlineWorker(worker)
    const response = await send(runner, {...data, progress})
    assert.ok(typeof response.error === 'string' && response.error.length > 0, progress)
    assert.equal(response.html, undefined)
  }
  await using fresh = offlineWorker(worker)
  assert.match((await render(fresh, data)).html, /计数 3/)
})

test('离线进度按版本、模块和样式隔离，同一版本的 HTML 与 ZIP 使用相同页面', async () => {
  const binding = 'version-a'
  const html = await exportWeb(component, 'html', [], binding)
  const {scope} = pageData(html.toString())
  assert.match(scope, /^[a-f0-9]{64}$/)
  const scopeOf = async (source: ComponentSource, version: string) =>
    pageData((await exportWeb(source, 'html', [], version)).toString()).scope
  assert.equal(await scopeOf(component, binding), scope)
  assert.notEqual(await scopeOf(component, 'version-b'), scope)
  assert.notEqual(await scopeOf({...component, modules: {...component.modules, 'initial.ts': 'export const n=4'}}, binding), scope)
  assert.notEqual(await scopeOf({...component, styles: {'page.css': 'button{color:blue}'}}, binding), scope)
  const zip = await exportWeb(component, 'zip', [], binding)
  assert.ok(zip.includes(html))
})

test('网页数据不能闭合脚本标签，受信脚本指纹、沙箱和离线策略完整', async () => {
  const unsafe = '</script><script>window.danger=true</script>'
  const html = (await exportWeb({...component, styles: {'page.css': '/*' + unsafe + '*/'}}, 'html', [])).toString()
  assert.equal(html.split('</script>').length, 3)
  assert.ok(!html.includes(unsafe) && !html.includes('allow-scripts'))
  const script = html.split('</script><script>')[1].split('</script>')[0]
  assert.ok(html.includes("'sha256-" + createHash('sha256').update(script).digest('base64') + "'"))
  assert.match(html, /connect-src 'none'.*form-action 'none'/)
  assert.match(html, /sandbox="allow-same-origin"/)
})

test('未改动模块和样式同样执行导出前敏感内容检查', async () => {
  const conflict = {statusCode: 409}
  for (const format of ['html', 'zip'] as const) {
    await assert.rejects(exportWeb({...component, modules: {...component.modules,
      'initial.ts': 'export const n=3 // D:/local/project'}}, format, ['D:/local/project']), conflict)
    await assert.rejects(exportWeb({...component, styles: {'page.css': '/* password=abcdefghi */'}}, format, []), conflict)
    await assert.rejects(exportWeb({...component, entry: 'missing.tsx'}, format, []), conflict)
  }
})
