import { Scope, type QuickJSWASMModule } from 'quickjs-emscripten-core'
import type { ComponentAction } from '../shared/preview.ts'
import { domRenderer, domSetup } from './component-dom.ts'
import { progressRenderer } from './component-progress.ts'

// 本地预览与离线成品共用隔离边界。代码和 React 库只能进入 QuickJS，不在宿主环境执行。
export function componentEngine(engine: QuickJSWASMModule, source: string, libraries: string, offline?: {progress?: string}) {
  const encoder = new TextEncoder()
  const vm = engine.newRuntime()
  vm.setMemoryLimit(32 * 1024 * 1024)
  vm.setMaxStackSize(512 * 1024)
  let deadline = performance.now() + 1500
  vm.setInterruptHandler(() => performance.now() > deadline)
  const ctx = vm.newContext()
  const step = Scope.withScope(scope => {
    const setup = scope.manage(ctx.evalCode(domSetup))
    const libs = scope.manage(ctx.evalCode(libraries))
    const renderer = scope.manage(ctx.evalCode(domRenderer))
    if (setup.error || libs.error || renderer.error) throw Error('无法加载工作台的 React 运行库。')
    const react = scope.manage(ctx.getProp(libs.value, 'React'))
    const client = scope.manage(ctx.getProp(libs.value, 'ReactDOMClient'))
    const dom = scope.manage(ctx.getProp(libs.value, 'ReactDOM'))
    const factory = scope.manage(ctx.evalCode(source))
    if (factory.error) throw Error('无法编译组件，请检查入口和依赖。')
    if (offline) {
      const prepare = scope.manage(ctx.evalCode(progressRenderer))
      if (prepare.error) throw Error('无法加载离线进度。')
      // 进度只按字符串传入，不能拼入可执行源码。
      const saved = scope.manage(ctx.newString(offline.progress ?? ''))
      const result = ctx.callFunction(prepare.value, ctx.undefined, libs.value, factory.value, renderer.value, saved)
      if (result.error) { result.error.dispose(); throw Error('无法初始化离线组件。') }
      return result.value
    }
    const app = scope.manage(ctx.callFunction(factory.value, ctx.undefined, libs.value))
    if (app.error) throw Error('组件初始化失败。请默认导出组件，并移除对外部环境的依赖。')
    const result = ctx.callFunction(renderer.value, ctx.undefined, react, client, dom, app.value)
    if (result.error) { result.error.dispose(); throw Error('无法挂载此 React 组件。') }
    return result.value
  })

  // 持久化的是各自 QuickJS 内的 React 树。宿主不注册网络、文件或函数桥接。
  return (action: ComponentAction | null) => {
    deadline = performance.now() + 400
    try {
      const html = Scope.withScope(scope => {
        const input = scope.manage(ctx.newString(JSON.stringify(action)))
        const result = scope.manage(ctx.callFunction(step, ctx.undefined, input))
        if (result.error || ctx.typeof(result.value) !== 'string') throw Error()
        const text = ctx.getString(result.value)
        if (encoder.encode(text).byteLength > 512 * 1024) throw Error()
        return text
      })
      if (!offline) return {html}
      const progress = Scope.withScope(scope => {
        const result = scope.manage(ctx.callFunction(step, ctx.undefined))
        return !result.error && ctx.typeof(result.value) === 'string' ? ctx.getString(result.value) : null
      })
      return {html, progress}
    } catch {
      return {error: performance.now() >= deadline ? '组件响应超时，预览已停止。' :
        '组件无法渲染或交互失败。请检查组件依赖和事件处理，或提供静态 preview.html。'}
    }
  }
}
