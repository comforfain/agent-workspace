import { Scope, type QuickJSHandle, type QuickJSWASMModule } from 'quickjs-emscripten-core'
import type { ProjectTrialJob } from './project-trial.ts'

export type TrialSeed = {
  id: string; tag: string; value: string; checked: boolean
  hidden: boolean; disabled: boolean; text: string; className: string
}
export type TrialAction = {id: string; type: 'input' | 'change' | 'click'; value: string; checked: boolean}
export type TrialNode = {tag: string; text: string; className: string; state?: string; children: TrialNode[]}
export type TrialPatch = {
  id: string; text?: string; children?: TrialNode[]; className?: string
  hidden?: boolean; disabled?: boolean; value?: string; checked?: boolean
}

// 任务接口仅在 QuickJS 中回放记录，脚本没有发起网络请求的能力。
const trialSetup = String.raw`(input => {
  const {parse, stringify} = JSON
  const {seeds, jobSource} = parse(input)
  const elements = new Map()
  const previous = new Map()
  const tags = new Set(['div', 'span', 'p', 'strong', 'li', 'small', 'b', 'em', 'ul', 'ol'])
  const fields = ['className', 'hidden', 'disabled', 'value', 'checked']
  let failed = false

  class Element {
    constructor(tag, seed = {}) {
      this.tagName = tag.toUpperCase()
      this.id = seed.id || ''
      this.className = seed.className || ''
      this.hidden = !!seed.hidden
      this.disabled = !!seed.disabled
      this.value = seed.value || ''
      this.checked = !!seed.checked
      this.files = []
      this.dataset = Object.create(null)
      this.listeners = new Map()
      this.textContent = seed.text || ''
      const tokens = () => new Set(this.className.split(/\s+/).filter(Boolean))
      const toggle = (name, force) => {
        const names = tokens()
        const on = force === undefined ? !names.has(name) : !!force
        if (on) names.add(name)
        else names.delete(name)
        this.className = [...names].join(' ')
        return on
      }
      this.classList = {
        toggle, contains: name => tokens().has(name),
        add: (...names) => names.forEach(name => toggle(name, true)),
        remove: (...names) => names.forEach(name => toggle(name, false))
      }
    }
    get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
    set textContent(value) {
      this.text = String(value ?? '')
      this.children = []
      this.list = false
    }
    set innerHTML(_) { throw Error() }
    append(...children) {
      this.list = true
      if (this.text) {
        this.children.push(new Element('span', {text:this.text}))
        this.text = ''
      }
      for (const child of children) {
        this.children.push(child instanceof Element ? child : new Element('span', {text:String(child)}))
      }
    }
    appendChild(child) { this.append(child); return child }
    replaceChildren(...children) { this.textContent = ''; this.append(...children) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    fire(type) {
      const event = {type, target:this, currentTarget:this, preventDefault() {}}
      for (const fn of this.listeners.get(type) || []) {
        const result = fn.call(this, event)
        if (result instanceof Promise) result.catch(() => { failed = true })
      }
    }
  }

  const byId = id => elements.get(id) ?? null
  globalThis.window = globalThis
  globalThis.matchMedia = () => ({matches:false})
  globalThis.document = {
    getElementById: byId,
    querySelector: selector => selector.startsWith('#') ? byId(selector.slice(1)) : null,
    createElement: tag => new Element(tag)
  }
  globalThis.fetch = async (url, options) => {
    if (!jobSource || (options?.method ?? 'GET') !== 'GET' || options?.body != null ||
        (url !== '/api/jobs' && url !== '/api/archives')) {
      throw Error('交互试用只能读取当前任务列表。')
    }
    const jobs = jobSource === true ? ['running', 'success', 'failed'].flatMap((status, index) =>
      ['demo', 'upload'].map((kind, offset) => {
        const n = index * 2 + offset + 1
        return {id:'demo-00' + n, status, kind, created_at:'2026-01-01T0' + n + ':00:00Z',
          message:'示例任务 ' + n + ' · ' + ['正在处理', '处理完成', '输入格式错误'][index]}
      })) : jobSource
    return {ok:true, status:200, json:async () => url === '/api/jobs' ? {jobs} : {archives:[]}}
  }

  for (const seed of seeds) {
    if (elements.has(seed.id)) throw Error()
    elements.set(seed.id, new Element(seed.tag, seed))
    previous.set(seed.id, seed)
  }
  let remaining
  function childNode(node, depth) {
    const tag = node.tagName.toLowerCase()
    if (--remaining < 0 || depth > 8 || !tags.has(tag)) throw Error()
    return {tag, text:node.text, className:node.className, state:node.dataset.state,
      children:node.children.map(child => childNode(child, depth + 1))}
  }
  // 按字段比较，避免用种子文本覆盖首屏原有的嵌套标记，或重置用户正在编辑的输入框。
  return action => {
    if (action !== undefined) {
      const {id, type, value, checked} = parse(action)
      const node = byId(id)
      if (!node || !['input', 'change', 'click'].includes(type)) throw Error()
      if (node.disabled) return
      node.value = previous.get(id).value = value
      node.checked = previous.get(id).checked = checked
      node.fire(type)
      return
    }
    if (failed) throw Error()
    const patches = []
    remaining = 256
    for (const [id, node] of elements) {
      const old = previous.get(id)
      const patch = {id}
      for (const key of fields) {
        if (node[key] !== old[key]) patch[key] = old[key] = node[key]
      }
      if (node.list) {
        const children = node.children.map(child => childNode(child, 1))
        const tree = stringify(children)
        if (tree !== old.tree) patch.children = children
        old.tree = tree
      } else {
        if (old.tree !== undefined || node.text !== old.text) patch.text = node.text
        old.text = node.text
        old.tree = undefined
      }
      if (Object.keys(patch).length > 1) patches.push(patch)
    }
    const result = stringify(patches)
    if (result.length > 131072) throw Error()
    return result
  }
})`

const failure = '页面脚本无法在隔离环境中完成交互，试用已停止。'
const encoder = new TextEncoder()

function limited(text: string, bytes: number) {
  if (text.length > bytes || encoder.encode(text).byteLength > bytes) throw Error(failure)
  return text
}

export function trialEngine(engine: QuickJSWASMModule, script: string, seeds: TrialSeed[], jobSource: boolean | ProjectTrialJob[]) {
  limited(script, 256 * 1024)
  const initial = limited(JSON.stringify({seeds, jobSource}), 256 * 1024)
  const vm = engine.newRuntime()
  vm.setMemoryLimit(16 * 1024 * 1024)
  vm.setMaxStackSize(512 * 1024)
  let deadline = 0
  vm.setInterruptHandler(() => performance.now() >= deadline)
  const ctx = vm.newContext()
  let dispatch: QuickJSHandle | undefined
  function dispose() {
    if (dispatch?.alive) dispatch.dispose()
    if (ctx.alive) ctx.dispose()
    if (vm.alive) vm.dispose()
  }

  function step(action: TrialAction | null): TrialPatch[] {
    deadline = performance.now() + (action ? 300 : 800)
    try {
      return Scope.withScope(scope => {
        if (!ctx.alive) throw Error()
        let completion: QuickJSHandle | undefined
        if (action === null) {
          if (dispatch) throw Error()
          const setup = scope.manage(ctx.evalCode(trialSetup))
          if (setup.error) throw Error()
          const input = scope.manage(ctx.newString(initial))
          const ready = scope.manage(ctx.callFunction(setup.value, ctx.undefined, input))
          if (ready.error) throw Error()
          dispatch = ready.value.dup()
          const page = scope.manage(ctx.evalCode(script, 'trial.js', {type:'global'}))
          if (page.error) throw Error()
          completion = page.value
        } else {
          if (!dispatch) throw Error()
          const input = scope.manage(ctx.newString(limited(JSON.stringify(action), 16 * 1024)))
          const event = scope.manage(ctx.callFunction(dispatch, ctx.undefined, input))
          if (event.error) throw Error()
        }
        // Promise 队列也计入本次时间预算，同时限制总任务数，阻止无限串联的微任务。
        for (let batches = 0; vm.hasPendingJob(); batches++) {
          if (batches >= 8 || performance.now() >= deadline) throw Error()
          const jobs = scope.manage(vm.executePendingJobs(16))
          if (jobs.error) throw Error()
        }
        // QuickJS 的任务队列完成并不保证页面入口返回的 Promise 成功。
        if (completion) {
          const state = ctx.getPromiseState(completion)
          if (state.type === 'rejected') scope.manage(state.error)
          if (state.type !== 'fulfilled') throw Error()
          if (!state.notAPromise) scope.manage(state.value)
        }
        const result = scope.manage(ctx.callFunction(dispatch, ctx.undefined))
        if (result.error || vm.hasPendingJob() || performance.now() >= deadline ||
            ctx.typeof(result.value) !== 'string') throw Error()
        return JSON.parse(limited(ctx.getString(result.value), 128 * 1024))
      })
    } catch {
      dispose()
      throw Error(failure)
    }
  }
  return Object.assign(step, {dispose})
}
