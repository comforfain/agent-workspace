import {parentPort, workerData} from 'node:worker_threads'
import {getQuickJS, Scope, type QuickJSHandle, type QuickJSWASMModule} from 'quickjs-emscripten'
import type {PageTestStatus} from './project-js-runner.ts'

// 这些替身只存在于 QuickJS 内。测试文件没有 Node 全局变量，不解析第三方模块。
// 在测试环境中保留原始的最后一个表达式，以便检查整个异步测试是否真的结束。
const execute = String.raw`(function(require, process, console, TextEncoder, setImmediate, setTimeout, source) {
  'use strict'
  return eval(source)
})`

// 此版 QuickJS 未提供运行时拒绝回调。在页面环境额外记录显式构造且没有下游处理器的
// Promise，如 void Promise.reject(...)。测试入口和各次跨环境调用的返回值另行核对。
const observe = String.raw`(() => {
  const pending = new Set()
  const add = pending.add.bind(pending), remove = pending.delete.bind(pending)
  const each = pending.forEach.bind(pending)
  globalThis.Promise = class extends Promise {
    constructor(perform) { super(perform); add(this) }
    then(ok, fail) { remove(this); return super.then(ok, fail) }
  }
  return () => {
    const list = {__proto__:null, length:0}
    each(item => {
      if (list.length >= 256) throw Error()
      list[list.length++] = item
    })
    return list
  }
})()`

const setup = String.raw`((html, source, old, evaluate, executeTest) => {
  'use strict'
  let assertions = 0, failed = false, invalid = false, opened = false, context
  const immediate = [], timers = []
  const same = Object.is, asPromise = Promise.resolve.bind(Promise)
  function check(ok) {
    ++assertions
    if (!ok) { failed = true; throw Error() }
  }
  function unsupported() { invalid = true; throw Error() }
  const process = {env:Object.freeze(old ? {CHECK_OLD_LIST:'1'} : {}), exitCode:0}
  const console = Object.freeze({log() {}, error() { invalid = true }})
  const modules = Object.freeze({
    'node:assert/strict':Object.freeze({ok: value => check(!!value), equal: (a,b) => check(same(a,b))}),
    'node:fs':Object.freeze({readFileSync(name, encoding) {
      if (name !== 'dns_rule_engine/web_ui.html' || encoding !== 'utf8' || opened) unsupported()
      opened = true
      return html
    }}),
    'node:vm':Object.freeze({
      createContext(seed) {
        if (context || !seed) unsupported()
        return context = seed
      },
      runInContext(code, target) {
        if (!context || context !== target || typeof code !== 'string') unsupported()
        return evaluate(code, context)
      },
    }),
  })
  class TextEncoder {
    encode(text = '') {
      const bytes = []
      for (const ch of String(text)) {
        const n = ch.codePointAt(0)
        if (n < 128) bytes.push(n)
        else if (n < 2048) bytes.push(192 | n >> 6, 128 | n & 63)
        else if (n >= 0xd800 && n <= 0xdfff) bytes.push(239,191,189)
        else if (n < 65536) bytes.push(224 | n >> 12,128 | (n >> 6) & 63,128 | n & 63)
        else bytes.push(240 | n >> 18,128 | (n >> 12) & 63,128 | (n >> 6) & 63,128 | n & 63)
      }
      return new Uint8Array(bytes)
    }
  }
  function schedule(queue, callback) {
    if (typeof callback !== 'function' || queue.length >= 64) unsupported()
    return queue.push(callback)
  }
  // 测试里的 flush() 必须等当前 Promise 链处理完，不能用 Promise.resolve() 代替。
  const done = executeTest(name => Object.hasOwn(modules,name) ? modules[name] : unsupported(),
    process, console, TextEncoder, fn => schedule(immediate,fn), fn => schedule(timers,fn), source)
  return {
    done,
    turn() {
      // 回调返回 false 也必须继续排空队列，且不能漏掉异步回调抛出的异常。
      if (immediate.length) return asPromise(immediate.shift()())
      if (timers.length) return asPromise(timers.shift()())
      return false
    },
    result() {
      if (failed) return 'fail'
      if (invalid || !opened || process.exitCode !== 0 || assertions !== (old ? 1 : 6)) return 'unknown'
      return 'pass'
    },
  }
})`

function scenario(engine: QuickJSWASMModule, html: string, script: string, old: boolean): PageTestStatus {
  const first = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  if (!first || Buffer.byteLength(first) > 240 * 1024) return 'unknown'
  const calls = old ? [first, 'loadJobs()', 'jobs.length'] :
    [first, 'start({demo: true})', 'jobs[0].status', 'loadJobs()', 'loadJobs()']
  const deadline = performance.now() + 900
  return Scope.withScope(scope => {
    const runtime = scope.manage(engine.newRuntime())
    runtime.setMemoryLimit(24 * 1024 * 1024)
    runtime.setMaxStackSize(512 * 1024)
    runtime.setInterruptHandler(() => performance.now() >= deadline)
    const test = scope.manage(runtime.newContext())
    const page = scope.manage(runtime.newContext())
    const pending = scope.manage(page.evalCode(observe))
    if (pending.error) return 'unknown'
    const completions: QuickJSHandle[] = []
    let index = 0
    // 测试和页面分属两个全局环境。复用页面上下文使后续查询能看到原有 let 声明。
    // 只桥接 QuickJS 值，不使用 Node vm，也不把访客对象转换成宿主对象。
    const evaluate = scope.manage(test.newFunction('runInContext', (code, seed) => {
      if (index >= calls.length || test.typeof(code) !== 'string' || test.getString(code) !== calls[index]) {
        index = -1
        throw Error()
      }
      if (!index) {
        for (const key of ['window','document','fetch','TextEncoder','setTimeout']) {
          const prop = scope.manage(test.getProp(seed,key))
          page.setProp(page.global,key,prop)
        }
      }
      const result = page.evalCode(calls[index++], 'page.js', {type:'global'})
      if (result.error) { index = -1; return {error:result.error} }
      completions.push(scope.manage(result.value.dup()))
      return result.value
    }))
    const make = scope.manage(test.evalCode(setup))
    const run = scope.manage(test.evalCode(execute))
    if (make.error || run.error) return 'unknown'
    const harness = scope.manage(test.callFunction(make.value, test.undefined, scope.manage(test.newString(html)),
      scope.manage(test.newString(script)), old ? test.true : test.false, evaluate, run.value))
    if (harness.error) return 'unknown'
    const done = scope.manage(test.getProp(harness.value,'done'))
    const turn = scope.manage(test.getProp(harness.value,'turn'))
    let budget = 512
    for (;;) {
      if (performance.now() >= deadline || --budget < 0) return 'unknown'
      if (runtime.hasPendingJob()) {
        const jobs = scope.manage(runtime.executePendingJobs(16))
        if (jobs.error) return 'unknown'
        budget -= jobs.value
        continue
      }
      const next = scope.manage(test.callFunction(turn,test.undefined))
      if (next.error) return 'unknown'
      if (test.eq(next.value,test.false)) break
      completions.push(next.value)
    }
    const final = test.getPromiseState(done)
    if (final.type === 'rejected') scope.manage(final.error)
    if (final.type !== 'fulfilled' || final.notAPromise) return 'unknown'
    scope.manage(final.value)
    const verdict = scope.manage(test.callFunction(scope.manage(test.getProp(harness.value,'result')),test.undefined))
    if (verdict.error || test.typeof(verdict.value) !== 'string' || index < 0 || performance.now() >= deadline) return 'unknown'
    const status = test.getString(verdict.value)
    if (status === 'fail') return 'fail'
    if (status !== 'pass' || index !== calls.length) return 'unknown'
    const list = scope.manage(page.callFunction(pending.value,page.undefined))
    if (list.error || runtime.hasPendingJob()) return 'unknown'
    const length = page.getNumber(scope.manage(page.getProp(list.value,'length')))
    for (let i = 0; i < length; i++) completions.push(scope.manage(page.getProp(list.value,i)))
    for (const completion of completions) {
      const state = test.getPromiseState(completion)
      if (state.type === 'rejected') scope.manage(state.error)
      if (state.type !== 'fulfilled') return 'unknown'
      if (!state.notAPromise) scope.manage(state.value)
    }
    return 'pass'
  })
}

if (parentPort) {
  const engine = await getQuickJS()
  const run = (old: boolean) => {
    try { return scenario(engine, workerData.html, workerData.script, old) }
    catch { return 'unknown' }
  }
  parentPort.postMessage({progress:run(false), staleList:run(true)})
}
