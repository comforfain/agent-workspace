import { isDeepStrictEqual } from 'node:util'
import { parentPort, workerData } from 'node:worker_threads'
import { getQuickJS, Scope } from 'quickjs-emscripten'
import type { AcceptanceSuite, CaseResult } from '../shared/acceptance.ts'

// 在加载候选模块之前捕获内建函数。只把参数交给候选代码，预期值和判分留在宿主。
// 逐项编码也能避免 JSON.stringify 把 NaN、数组空洞等静默转换成 null。
const invoke = `(() => {
  const { parse, stringify } = JSON
  const { keys, getPrototypeOf, prototype, hasOwn } = Object
  const { isArray } = Array
  const finite = Number.isFinite
  const apply = Reflect.apply
  const invalid = () => { throw '返回值须为同步 JSON 数据，不能包含 Promise、非有限数或其他特殊对象。' }
  function encode(value, depth) {
    if (depth > 32) throw '返回值嵌套过深或存在循环引用。'
    if (value === null || typeof value === 'boolean' || typeof value === 'string' || finite(value)) return stringify(value)
    if (typeof value !== 'object') invalid()
    const array = isArray(value)
    if (!array && getPrototypeOf(value) !== prototype && getPrototypeOf(value) !== null) invalid()
    const names = keys(value)
    if (array && names.length !== value.length) invalid()
    let text = array ? '[' : '{'
    for (let i = 0; i < names.length; i++) {
      const key = array ? i : names[i]
      if (!hasOwn(value, key)) invalid()
      if (i) text += ','
      if (!array) text += stringify(key) + ':'
      text += encode(value[key], depth + 1)
      if (text.length > 65536) throw '返回值过长。'
    }
    return text + (array ? ']' : '}')
  }
  return (fn, args) => encode(apply(fn, undefined, parse(args)), 0)
})()`

const { source, suite } = workerData as { source: string; suite: AcceptanceSuite }
const engine = await getQuickJS()

function runCase(input: AcceptanceSuite['cases'][number]): CaseResult {
  // 每例新建运行时，不注册文件、网络、模块加载器或 Node 回调。
  return Scope.withScope(scope => {
    const runtime = scope.manage(engine.newRuntime())
    runtime.setMemoryLimit(16 * 1024 * 1024)
    runtime.setMaxStackSize(512 * 1024)
    const deadline = performance.now() + 150
    runtime.setInterruptHandler(() => performance.now() >= deadline)
    const context = scope.manage(runtime.newContext())
    const call = scope.manage(context.unwrapResult(context.evalCode(invoke)))
    const format = scope.manage(context.unwrapResult(context.evalCode('((toString) => e => toString(e))(String)')))
    function message(error: Parameters<typeof context.getString>[0]) {
      if (performance.now() >= deadline) return '执行超时，已中断。'
      const text = scope.manage(context.callFunction(format, context.undefined, error))
      return text.error ? '运行异常，无法读取错误信息。' : context.getString(text.value).slice(0, 500)
    }
    const loaded = scope.manage(context.evalCode(source, 'candidate.mjs', { type: 'module' }))
    if (loaded.error) throw new Error('模块加载失败。' + message(loaded.error))
    const state = context.getPromiseState(loaded.value)
    if (state.type !== 'fulfilled' || !state.notAPromise) {
      if (state.type === 'fulfilled') state.value.dispose()
      if (state.type === 'rejected') state.error.dispose()
      throw new Error('验收模块不支持顶层 await。')
    }
    const fn = scope.manage(context.getProp(loaded.value, suite.exportName))
    if (context.typeof(fn) !== 'function') throw new Error('模块未导出函数 ' + suite.exportName + '。')
    const args = scope.manage(context.newString(JSON.stringify(input.args)))
    const output = scope.manage(context.callFunction(call, context.undefined, fn, args))
    if (output.error) return { status: 'error', error: message(output.error) }
    const actual = context.getString(output.value)
    if (Buffer.byteLength(actual) > 65536) return { status: 'error', error: '返回值超过 64 KiB。' }
    if (isDeepStrictEqual(JSON.parse(actual), input.expected)) return { status: 'passed' }
    return { status: 'failed', actual: actual.length > 1000 ? actual.slice(0, 1000) + '…' : actual }
  })
}

try {
  const results = suite.cases.map(runCase)
  parentPort!.postMessage({ results })
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message.slice(0, 500) : '无法运行验收模块。' })
}
