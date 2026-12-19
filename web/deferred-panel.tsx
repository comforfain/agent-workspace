import {useEffect, useState, type ComponentType} from 'react'
import {panelLoader} from './panel-loader'

// 加载失败只替换对应区域，保留外层导航、筛选和输入，切换页面后忽略迟到的响应。
export function deferredPanel<Props extends object>(name:string, load:()=>Promise<ComponentType<Props>>) {
  const loader = panelLoader(load)
  function DeferredPanel(props:Props) {
    const [Panel,setPanel] = useState(loader.current)
    const [failed,setFailed] = useState(false)
    useEffect(()=>{
      if (Panel || failed) return
      let active = true
      loader.read().then(component=>{if (active) setPanel(()=>component)},()=>{
        if (active) setFailed(true)
      })
      return ()=>{active=false}
    },[Panel,failed])
    if (Panel) return <Panel {...props}/>
    if (!failed) return <p role="status" className="quiet">正在加载{name}…</p>
    return <div className="warning" role="alert">
      <p>{name}加载失败。请检查本机工作台连接。若仍打不开，请保留未提交的文字后刷新页面。</p>
      <button type="button" className="secondary" onClick={()=>setFailed(false)}>重新加载{name}</button>
    </div>
  }
  DeferredPanel.preload = loader.preload
  return DeferredPanel
}
