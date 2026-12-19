// 同一功能的预加载和首次打开共用一次读取。只缓存成功的结果，失败后由用户决定是否重试。
export function panelLoader<T>(load:()=>Promise<T>) {
  let value:T | undefined
  let pending:Promise<T> | undefined
  function read() {
    if (value !== undefined) return Promise.resolve(value)
    pending ??= Promise.resolve().then(load).then(module=>value=module).finally(()=>{pending=undefined})
    return pending
  }
  return {current:()=>value,read,preload:()=>{void read().catch(()=>{})}}
}
