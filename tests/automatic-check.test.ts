import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { checkComponent } from '../server/automatic-check.ts'
import { cannotRecommend, type AutomaticCheck } from '../shared/automatic.ts'
import type { ComponentSource } from '../server/component-source.ts'

function component(body: string, entry = 'App.tsx'): ComponentSource {
  const code = 'import {useState} from "react"; export default function App() {' + body + '}'
  return {entry, modules: {[entry]: code}, imports: {[entry]: {}}, styles: {}}
}

async function check(source: ComponentSource | undefined, ok = true) {
  const {signal} = new AbortController()
  const result = await checkComponent(source, signal)
  assert.equal(result.ok, ok)
  assert.ok(result.detail.trim())
  assert.doesNotMatch(JSON.stringify(result), /私密/)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  assert.ok(Array.isArray(result.trials))
  // 按类型和编号断言，允许独立的操作以不同顺序完成。
  return result.trials.toSorted((a, b) => a.kind.localeCompare(b.kind) || a.ordinal - b.ordinal)
}

test('首帧有正文，隐藏、禁用、只读、敏感或不支持的控件均不尝试', {timeout: 60_000}, async () => {
  const source = component(`
    const fail = () => { throw Error("私密异常") }
    return <>
      <h1>用户私密正文</h1>
      <div hidden><input /><button onClick={fail}>私密按钮</button></div>
      <div style={{display: "none"}}><textarea onChange={fail} /></div>
      <button disabled onClick={fail} />
      <button data-aw-click="99">无处理器</button>
      <input readOnly value="私密内容" />
      <input type="password" onChange={fail} />
      <input type="file" onChange={fail} />
      <input type="hidden" onChange={fail} />
      <a href="#" onClick={fail}>私密链接</a>
    </>
  `)
  assert.deepEqual(await check(source), [])
})

test('每个按钮从首帧独立尝试，交互后空白或报错都不影响其他结果和首帧判断', {timeout: 60_000}, async () => {
  const source = component(`
    const [page, setPage] = useState("初始")
    if (page === "空白") return null
    if (page === "完成") return <p>私密结果</p>
    return <>
      <button disabled onClick={() => {}} />
      <button onClick={() => setPage("空白")}>私密按钮</button>
      <button onClick={() => { throw Error("私密异常") }} />
      <button onClick={() => setPage("完成")} />
    </>
  `, '私密路径.tsx')
  assert.deepEqual(await check(source), [
    {kind: 'button', ordinal: 1, outcome: 'empty'},
    {kind: 'button', ordinal: 2, outcome: 'error'},
    {kind: 'button', ordinal: 3, outcome: 'changed'},
  ])
})

test('最多三次优先覆盖不同控件，区分无反馈、仅输入变化和页面文字更新', {timeout: 60_000}, async () => {
  const source = component(`
    const [text, setText] = useState("私密初值")
    const [checked, setChecked] = useState(false)
    return <>
      <button onClick={() => {}}>无反馈</button>
      <button onClick={() => {}} />
      <button onClick={() => {}} />
      <input value={text} placeholder="私密提示" onChange={e => setText(e.target.value)} />
      <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
      <output>{checked ? "私密结果" : "未选"}</output>
    </>
  `)
  assert.deepEqual(await check(source), [
    {kind: 'button', ordinal: 1, outcome: 'unchanged'},
    {kind: 'checkbox', ordinal: 1, outcome: 'changed'},
    {kind: 'text', ordinal: 1, outcome: 'input-only'},
  ])
})

test('隐藏文本变化不算反馈，仅改变选择也不算页面其他部分更新', {timeout: 60_000}, async () => {
  const source = component(`
    const [count, setCount] = useState(0)
    return <>
      <span role="button" onClick={() => setCount(1)}>试用</span>
      <div hidden>{count}</div>
      <select defaultValue="a"><option value="a">甲</option><option value="b">乙</option></select>
    </>
  `)
  assert.deepEqual(await check(source), [
    {kind: 'button', ordinal: 1, outcome: 'unchanged'},
    {kind: 'select', ordinal: 1, outcome: 'input-only'},
  ])
})

test('多行文本和单选只更新自身，下拉选择有效选项并更新其他控件状态', {timeout: 60_000}, async () => {
  const source = component(`
    const [choice, setChoice] = useState("当前")
    return <>
      <textarea defaultValue="私密初值" />
      <input type="radio" name="私密名称" />
      <select value={choice} onChange={e => setChoice(e.target.value)}>
        <option value="当前">当前</option>
        <option disabled value="禁用">禁用</option>
        <option value="私密&选项">私密标签</option>
      </select>
      <button disabled={choice !== "私密&选项"}>继续</button>
    </>
  `)
  assert.deepEqual(await check(source), [
    {kind: 'radio', ordinal: 1, outcome: 'input-only'},
    {kind: 'select', ordinal: 1, outcome: 'changed'},
    {kind: 'text', ordinal: 1, outcome: 'input-only'},
  ])
})

test('缺少入口、编译失败、渲染异常均不通过，不泄露文件名或异常信息', {timeout: 60_000}, async () => {
  for (const source of [
    undefined, {...component('return null'), entry: '私密路径.tsx'}, {...component('return null'), entry: 'constructor'},
    component('return <', '私密路径.tsx'), component('throw Error("私密异常")'),
  ]) {
    assert.deepEqual(await check(source, false), [])
  }
})

test('首帧为空、仅有样式、不可显示的子树或隐藏控件时不通过', {timeout: 60_000}, async () => {
  for (const body of [
    'return null',
    'return <div title="私密属性">&nbsp;{"\\u200b"}</div>',
    'return <script>私密脚本</script>',
    'return <><style>{"main > div { color: red }"}</style><noscript>私密正文</noscript><template><button /></template></>',
    'return <><section hidden><div><input /><b>私密正文</b></div></section><input type="hidden" /><input type="password" /></>',
    'return <><div style={{display: "none"}}><button /></div><p style={{visibility: "hidden"}}>私密正文</p></>',
  ]) {
    assert.deepEqual(await check(component(body), false), [])
  }
})

test('已取消或渲染过程中取消时保留取消原因并解绑监听器', {timeout: 60_000}, async () => {
  const controller = new AbortController()
  const {signal} = controller
  const pending = checkComponent(component('while (true) {}'), signal)
  controller.abort(new Error('私密取消原因'))
  await assert.rejects(pending, error => error === signal.reason)
  await assert.rejects(checkComponent(undefined, signal), error => error === signal.reason)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('复验优先重试原来报错的操作，删除或清空处理器不能据此推荐', {timeout: 60_000}, async () => {
  const previous: AutomaticCheck = {slot: 'A', ok: true, detail: '', trials: [
    {kind: 'button', ordinal: 2, outcome: 'error'},
  ]}
  const {signal} = new AbortController()
  const prefix = 'const [n, setN] = useState(0); return <><input onChange={()=>{}}/>' +
    '<input type="checkbox" onChange={()=>{}}/><button onClick={()=>{}}>取消</button>'
  for (const control of ['', '<button>更新</button>', '<button onClick={()=>{}}>更新</button>']) {
    const result = await checkComponent(component(prefix + control + '</>'), signal, previous)
    assert.equal(result.ok, true)
    assert.equal(result.unconfirmed, true)
    assert.ok(cannotRecommend({...result, slot: 'A'}))
  }
  const fixed = await checkComponent(component(prefix + '<button onClick={()=>setN(n+1)}>更新 {n}</button></>'), signal, previous)
  assert.equal(fixed.trials.length, 3)
  assert.deepEqual(fixed.trials[0], {kind: 'button', ordinal: 2, outcome: 'changed'})
  assert.ok(!cannotRecommend({...fixed, slot: 'A'}))
})
