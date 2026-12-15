// 这两段代码仅由 QuickJS 执行。ReactDOM 操作的是沙箱自己的节点和任务队列，
// 没有宿主回调。输出仍属于不可信 HTML，展示前必须由预览页重建允许的元素。
export const domSetup = String.raw`(() => {
  const tasks = []
  const noop = () => {}
  globalThis.window = globalThis
  globalThis.HTMLIFrameElement = class {}
  globalThis.navigator = { userAgent: '' }
  globalThis.performance = { now: () => Date.now() }
  globalThis.console = { log: noop, warn: noop, error: noop, info: noop, debug: noop }
  // React 在提交阶段捕获异常。等它完成本次提交后再向 QuickJS 调用方报告，
  // 避免回调本身再次触发错误边界。
  globalThis.reportError = error => { tasks.unshift(() => { throw error }) }
  globalThis.queueMicrotask = callback => { tasks.push(callback) }
  globalThis.setImmediate = queueMicrotask

  class Element {
    constructor(tag, ns = 'http://www.w3.org/1999/xhtml') {
      this.nodeType = 1
      this.localName = tag
      this.tagName = this.nodeName = tag.toUpperCase()
      this.namespaceURI = ns
      this.ownerDocument = document
      this.parentNode = null
      this.childNodes = []
      this.attrs = Object.create(null)
      this.listeners = Object.create(null)
      this.style = Object.create(null)
      Object.defineProperty(this.style, 'setProperty', { value(key, value) { this[key] = value } })
      if (tag === 'input') this.type = 'text'
    }
    get firstChild() { return this.childNodes[0] ?? null }
    get lastChild() { return this.childNodes.at(-1) ?? null }
    get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null }
    appendChild(child) { return this.insertBefore(child, null) }
    insertBefore(child, before) {
      if (before === child) return child
      child.parentNode?.removeChild(child)
      const index = before ? this.childNodes.indexOf(before) : this.childNodes.length
      if (index < 0) throw Error('找不到要插入的节点。')
      this.childNodes.splice(index, 0, child)
      child.parentNode = this
      return child
    }
    removeChild(child) {
      const index = this.childNodes.indexOf(child)
      if (index < 0) throw Error('找不到要移除的节点。')
      this.childNodes.splice(index, 1)
      child.parentNode = null
      return child
    }
    set textContent(value) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes.length = 0
      if (value) this.appendChild(document.createTextNode(value))
    }
    get textContent() { return this.childNodes.map(node => node.textContent).join('') }
    set innerHTML(_) { throw Error('互动预览不支持直接写入 HTML。') }
    setAttribute(key, value) { this.attrs[key] = String(value) }
    setAttributeNS(_, key, value) { this.setAttribute(key, value) }
    removeAttribute(key) {
      delete this.attrs[key]
      if (key === 'type' && this.localName === 'input') this.type = 'text'
    }
    getAttribute(key) { return this.attrs[key] ?? null }
    hasAttribute(key) { return Object.hasOwn(this.attrs, key) }
    addEventListener(name, callback, capture) { this.listeners[(capture ? 'capture:' : '') + name] = callback }
    removeEventListener(name, _, capture) { delete this.listeners[(capture ? 'capture:' : '') + name] }
    focus() { document.activeElement = this }
    get options() {
      return this.childNodes.flatMap(n => n.localName === 'optgroup' ? n.childNodes : [n])
        .filter(n => n.localName === 'option')
    }
    get selected() { return this.isSelected }
    set selected(value) {
      const select = this.parentNode?.localName === 'optgroup' ? this.parentNode.parentNode : this.parentNode
      if (value && select && !select.multiple) {
        for (const option of select.options) option.isSelected = false
      }
      this.isSelected = value
    }
    get value() {
      if (this.localName === 'option') return this.attrs.value ?? this.textContent
      if (this.localName === 'select') return this.options.find(option => option.selected)?.value ?? ''
      return this.currentValue ?? this.defaultValue ?? ''
    }
    set value(value) { this.currentValue = String(value) }
    querySelectorAll() { return [] }
  }
  globalThis.document = {
    nodeType: 9, defaultView: window, oninput: null, addEventListener: noop, removeEventListener: noop,
    createElement: tag => new Element(tag),
    createElementNS: (ns, tag) => new Element(tag, ns),
    createTextNode: text => ({
      nodeType: 3, nodeValue: String(text), parentNode: null,
      get textContent() { return this.nodeValue }
    }),
    flushTasks() {
      // 仅运行当前步骤的同步调度。没有持续计时器或后台任务。
      for (let i = 0; tasks.length; i++) {
        if (i >= 64) throw Error('组件更新次数过多。')
        tasks.shift()()
      }
    }
  }
  document.documentElement = document.createElement('html')
  document.body = document.createElement('body')
})()`

export const domRenderer = String.raw`((React, ReactDOMClient, ReactDOM, App) => {
  const container = document.body
  const root = ReactDOMClient.createRoot(container, { onUncaughtError: reportError })
  const empty = new Set(['br', 'hr', 'wbr', 'col', 'input', 'img'])
  const targets = new Map()
  const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const cssName = key => key.startsWith('--') ? key : key === 'cssFloat' ? 'float'
    : key.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase()).replace(/^ms-/, '-ms-')
  const checkable = node => node.type === 'checkbox' || node.type === 'radio'
  function dispatch(action) {
    const current = targets.get(action.id)
    if (!current || current.type !== action.type) throw Error('预览操作已失效。')
    const target = current.node
    let type = action.type
    if (type === 'change') {
      if (checkable(target)) {
        if (typeof action.checked !== 'boolean') throw Error('勾选状态无效。')
        target.checked = action.checked
        type = 'click'
      } else {
        if (typeof action.value !== 'string' || action.value.length > 1024) throw Error('输入内容无效或过长。')
        if (target.localName === 'select') {
          const option = target.options.find(item => item.value === action.value)
          if (!option) throw Error('选项不存在。')
          option.selected = true
        } else {
          // 用户编辑会绕过 React 安装在 value 属性上的写入跟踪器。
          target.currentValue = action.value
          type = 'input'
        }
      }
    }
    const event = { type, target, button: 0 }
    container.listeners['capture:' + type]?.(event)
    if (!event.cancelBubble) container.listeners[type]?.(event)
  }
  function serialize() {
    targets.clear()
    const chunks = []
    let nodes = 0, remaining = 256 * 1024
    function write(text) {
      remaining -= text.length
      if (remaining < 0) throw Error('组件输出过长。')
      chunks.push(text)
    }
    function visit(node, depth) {
      if (depth > 96 || ++nodes > 12000) throw Error('组件结构过大。')
      if (node.nodeType === 3) return write(escape(node.nodeValue))
      const tag = node.localName
      if (!/^[a-z][a-z0-9-]*$/i.test(tag)) throw Error('组件标签无效。')
      write('<' + tag)
      const attrs = { ...node.attrs }
      if (tag === 'input') {
        attrs.type = node.type
        if (node.checked) attrs.checked = ''
        if (node.value) attrs.value = node.value
      }
      if (tag === 'option' && node.selected) attrs.selected = ''
      const styles = Object.entries(node.style).filter(([, value]) => value !== '')
      if (styles.length) attrs.style = styles.map(([key, value]) => cssName(key) + ':' + value).join(';')
      for (const [key, value] of Object.entries(attrs)) {
        if (/^[a-z][\w.-]*$/i.test(key) && !/^(?:on|data-aw-)/i.test(key)) {
          write(' ' + key + '="' + escape(value) + '"')
        }
      }
      function register(type) {
        const id = targets.size + 1
        targets.set(id, { node, type })
        write(' data-aw-' + type + '="' + id + '"')
      }
      if (!node.hasAttribute('disabled')) {
        // React 使用根节点事件委托，onclick 占位函数在处理器移除后仍可能存在。
        // 仅用当前 props 判断目标，实际事件由 ReactDOM 的捕获和冒泡监听器处理。
        const key = Object.keys(node).find(name => name.startsWith('__reactProps$'))
        const props = key && node[key]
        if (props ? props.onClick || props.onClickCapture : node.onclick) register('click')
        if (['input', 'select', 'textarea'].includes(tag) && !node.hasAttribute('readOnly') &&
            !node.multiple && !/^(?:password|hidden|image|file|button|submit|reset)$/i.test(node.type)) register('change')
      }
      write('>')
      if (empty.has(tag)) return
      if (tag === 'textarea') write(escape(node.value))
      else if (tag === 'style') write(node.textContent.replaceAll('<', '\\3c '))
      else for (const child of node.childNodes) visit(child, depth + 1)
      write('</' + tag + '>')
    }
    for (const child of container.childNodes) visit(child, 0)
    return chunks.join('')
  }
  return actionJSON => {
    const action = JSON.parse(actionJSON)
    ReactDOM.flushSync(() => {
      if (action === null) root.render(React.createElement(App))
      else dispatch(action)
    })
    document.flushTasks()
    return serialize()
  }
})`
