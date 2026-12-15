// 仅在离线 Worker 的 QuickJS 内运行。每次只读取根组件最后提交的状态，
// 避免按可变的 DOM 编号重放事件，也不把浏览器存储或文件句柄交给组件。
export const progressRenderer = String.raw`((libs, factory, renderer, saved) => {
  const {React, ReactDOMClient, ReactDOM} = libs
  const {useState, useReducer, useLayoutEffect} = React
  const initial = saved ? JSON.parse(saved) : null
  let current = null, committed = null, nested = false

  function track(hook, args, restore) {
    if (!current) {
      // 子组件的挂载顺序会随列表、筛选等改变，不猜测它们的身份。
      nested = true
      return hook(...args)
    }
    const index = current.length
    const pair = initial && !committed && index < initial.length
      ? restore(initial[index]) : hook(...args)
    current.push(pair[0])
    return pair
  }
  React.useState = (...args) => track(useState, args, value => useState(value))
  React.useReducer = (...args) => track(useReducer, args, value => useReducer(args[0], value))
  const App = factory(libs)
  function Root(props) {
    const values = current = []
    try {
      const view = App(props)
      useLayoutEffect(() => { committed = values })
      return view
    } finally { current = null }
  }
  const simple = typeof App === 'function' && !App.prototype?.isReactComponent
  const render = renderer(React, ReactDOMClient, ReactDOM, simple ? Root : App)

  // 防止 JSON 把日期、循环引用、特殊数值等静默改成另一种数据。
  function snapshot() {
    if (nested || !committed?.length || committed.length > 128 ||
        (initial && initial.length !== committed.length)) return null
    const seen = new Set()
    let budget = 16384
    function check(value, depth) {
      if (--budget < 0 || depth > 32) return false
      if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
      if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
      if (typeof value !== 'object' || seen.has(value)) return false
      seen.add(value)
      const list = Array.isArray(value)
      if (!list && Object.getPrototypeOf(value) !== Object.prototype) return false
      const keys = Object.keys(value)
      if (list && keys.length !== value.length || Reflect.ownKeys(value).length !== keys.length + Number(list)) return false
      return keys.every((key, i) => (!list || key === String(i)) &&
        check(Object.getOwnPropertyDescriptor(value, key).value, depth + 1))
    }
    return check(committed, 0) ? JSON.stringify(committed) : null
  }
  return action => action === undefined ? snapshot() : render(action)
})`
