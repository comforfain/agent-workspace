import {useEffect, useRef, useState} from 'react'
import type {CopyEntry, CopyGroup, CopyInventory, CopyResult} from '../shared/project-copies'
import {api} from './api'
import {CopyVersionsDialog} from './copy-versions'
import {bytesLabel, sizeLabel} from './file-size'
import {Glyph} from './workspace-art'
import './project-copies.css'

type Result = CopyResult | {state:'error'; message:string}
type Results = ReadonlyMap<string,Result>
type Target = {taskId:string; key:string}
type Restored = {key:string;count:number}
type Flight = {key:string; opening:boolean}
type Filter = 'all'|'modified'|'attention'

function needsAttention(result?:Result) {
  return !!result && (result.state === 'unknown' || !('size' in result) || result.size.partial)
}

export function copyTotals(entries:CopyEntry[], results:Results) {
  let measured=0, bytes=0, partial=false, checked=0, modified=0, attention=0
  for (const item of entries) {
    const result = results.get(item.key)
    if (!result) continue
    checked++
    if (result.state === 'modified') modified++
    if (needsAttention(result)) attention++
    if ('size' in result) {
      measured++
      bytes += result.size.bytes
      partial ||= result.size.partial
    }
  }
  return {measured,bytes,checked,modified,attention,partial:partial || measured < entries.length}
}

function copyName(item:CopyEntry) {
  if (item.slot === 'web') return '网页优化版 '+item.iteration
  return item.slot === 'C' ? '融合版 C' : '副本 '+item.slot
}

const states = {
  clean:['无额外改动','与任务开始时相比，未发现多出的文件或改动。任务仍引用这份副本，建议保留。'],
  modified:['有变化','文件、目录或提交与初始版本不同，可能包含未保存到原项目的内容。请保留并核对。'],
  busy:['使用中','有任务或会话正在使用项目。结束后再检查。'],
  missing:['目录缺失','请先核对磁盘和原位置。如果找不到原文件夹，点“恢复副本”查看可用版本。'],
  invalid:['登记异常','无法核实目录、分支或 Git 登记。请检查副本是否曾被移动或替换。'],
  unknown:['需核对','无法完整核对副本。请检查权限、工作树锁和 Git 状态，先保留原文件。'],
  error:['检查失败',''],
} as const

type Actions = {
  flight?:Flight; check:(targets:Target[],open?:boolean)=>void; canOpen:boolean; viewTask?:(id:string)=>void
  versions?:(item:CopyEntry)=>void
  restored?:Restored
}

export function CopyTask({group,results,flight,check,canOpen,viewTask,versions,restored}:Actions & {group:CopyGroup;results:Results}) {
  const totals = copyTotals(group.copies,results)
  const date = new Date(group.createdAt)
  return <section className="copy-task" aria-label={group.title}>
    <header>
      <div><h4>{group.title}</h4>
        <small>{date.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}
          {' · '}{group.copies.length} 份{totals.measured > 0 && ' · '+(totals.partial ? '部分统计 ' : '')+bytesLabel(totals.bytes)}</small>
      </div>
      {viewTask && <button type="button" onClick={()=>viewTask(group.id)}>查看任务<Glyph name="next"/></button>}
    </header>
    {group.copies.map(item=>{
      const result = results.get(item.key)
      const size = result && 'size' in result ? result.size : undefined
      const active = flight?.key === item.key
      const target = {taskId:group.id,key:item.key}
      const label = active ? (flight.opening ? '正在打开…' : '正在检查…') : result ? states[result.state][0] : '待检查'
      return <details key={item.key}>
        <summary>
          <b>{copyName(item)}</b>
          <span className="copy-state" data-state={active ? 'checking' : result?.state}>{label}</span>
          <span className="copy-bytes">{size ? (size.partial ? '部分 ' : '')+bytesLabel(size.bytes) : '—'}</span>
          <Glyph name="down"/>
        </summary>
        <div className="copy-meta">
          {restored?.key === item.key && <p role="status" className="manager-success">
            {restored.count ? '已恢复 '+restored.count+' 项改动。' : '已按初始版本重建副本。'}原项目未改动。
          </p>}
          {item.hasSession && <p>已有会话关联这份副本，继续提问需要原目录。</p>}
          <p>{result?.state === 'error' ? result.message : result ? states[result.state][1] : '检查后可看到文件大小、改动和保留建议。'}</p>
          {size && <p>{sizeLabel(size)}{size.partial && '。已达到统计上限或有文件无法读取。'}</p>}
          <dl><dt>位置</dt><dd dir="auto">{item.path}</dd><dt>分支</dt><dd dir="auto">{item.branch}</dd></dl>
          <div>
            <button type="button" disabled={!!flight} onClick={()=>check([target])}>{result ? '重新检查' : '单独检查'}</button>
            {versions && group.status === 'ready' && <button type="button" disabled={!!flight} onClick={()=>versions(item)}>
              {result?.state === 'missing' ? '恢复副本' : result?.state === 'modified' ? '归档改动' : '归档与恢复'}</button>}
            {canOpen && size && result?.state !== 'unknown' &&
              <button type="button" disabled={!!flight} onClick={()=>check([target],true)}>打开副本文件夹</button>}
          </div>
        </div>
      </details>
    })}
  </section>
}

function failure(reason:unknown) {
  if (reason instanceof Error && reason.name === 'TimeoutError') return '检查超时，请稍后单独检查。'
  return reason instanceof Error && !(reason instanceof TypeError) ? reason.message : '工作台连接中断，请恢复连接后重试。'
}

export function ProjectCopies({url,path,canOpen,queued,viewTask}:{
  url:string; path:string; canOpen:boolean; queued:boolean; viewTask?:(id:string)=>void
}) {
  const [groups,setGroups] = useState<CopyGroup[]>()
  const [results,setResults] = useState<Results>(new Map())
  const [flight,setFlight] = useState<Flight>()
  const [message,setMessage] = useState('')
  const [error,setError] = useState('')
  const [filter,setFilter] = useState<Filter>('all')
  const [selection,setSelection] = useState<{group:CopyGroup;item:CopyEntry}>()
  const [restored,setRestored] = useState<Restored>()
  const controller = useRef<AbortController | null>(null)
  const base = url+'/copies'

  async function load() {
    const request = new AbortController()
    controller.current = request
    setError('')
    setMessage('')
    setGroups(undefined)
    setRestored(undefined)
    setResults(new Map())
    setFilter('all')
    try {
      const inventory = await api<CopyInventory>(base,undefined,AbortSignal.any([request.signal,AbortSignal.timeout(15_000)]))
      if (inventory.path !== path) throw new Error('项目位置已变化，请刷新工作台。')
      if (!request.signal.aborted) setGroups(inventory.groups)
    } catch (reason) {
      if (!request.signal.aborted) setError(failure(reason))
    } finally {
      if (controller.current === request) controller.current = null
    }
  }
  useEffect(()=>{
    void load()
    return ()=>{controller.current?.abort();controller.current=null}
  },[base,path])

  // 逐份检查，每份都从服务端重新核对登记。切换项目或停止后不再处理晚到的请求。
  async function check(targets:Target[],open=false,completed?:Restored) {
    if (controller.current) return
    const request = new AbortController()
    controller.current = request
    setMessage('')
    setError('')
    setRestored(completed)
    if (completed) setResults(previous=>{const next=new Map(previous);next.delete(completed.key);return next})
    if (targets.length > 1) {setFilter('all'); setResults(new Map())}
    try {
      for (const target of targets) {
        if (request.signal.aborted) return
        setFlight({key:target.key,opening:open})
        const signal = AbortSignal.any([request.signal,AbortSignal.timeout(45_000)])
        try {
          const result = await api<CopyResult|{ok:true}>(base+(open ? '/open-folder' : '/check'),{path,...target},signal)
          if (request.signal.aborted) return
          if ('ok' in result) setMessage('已请求文件资源管理器打开副本。')
          else setResults(previous=>new Map(previous).set(target.key,result))
        } catch (reason) {
          if (request.signal.aborted) return
          const message = failure(reason)
          if (open) setError(message)
          else setResults(previous=>new Map(previous).set(target.key,{state:'error',message}))
          if (signal.aborted || reason instanceof TypeError || (reason as {status?:number})?.status === 409) {
            setError(message)
            break
          }
        }
      }
    } finally {
      if (controller.current === request) {
        controller.current = null
        setFlight(undefined)
      }
    }
  }
  function stop() {
    controller.current?.abort()
    controller.current = null
    setFlight(undefined)
    setMessage('已停止，保留已完成的检查。')
  }
  const entries = groups?.flatMap(group=>group.copies) ?? []
  const totals = copyTotals(entries,results)
  const registered = groups?.filter(group=>group.copies.length) ?? []
  const pending = groups?.filter(group=>!group.copies.length) ?? []
  const matches = {
    all: registered,
    modified: registered.filter(group=>group.copies.some(c=>results.get(c.key)?.state === 'modified')),
    attention: registered.filter(group=>group.copies.some(c=>needsAttention(results.get(c.key)))),
  }
  const filters = [['all','全部任务'],['modified','有变化'],['attention','需核对']] as const
  const visible = matches[filter]
  const targets = () => registered.flatMap(group=>group.copies.map(({key})=>({taskId:group.id,key})))
  return <section className="project-copies" aria-label="已登记的任务副本">
    {error && <p role="alert" className="manager-error">{error}</p>}
    {!groups && !error && <p role="status">正在读取副本列表…</p>}
    {(groups || error) && <div className="copy-overview">
      <div>
        <span>{groups ? registered.length+' 个任务 · '+entries.length+' 份已登记副本' : '副本列表暂时不可用'}</span>
        {!!entries.length && <strong>{totals.measured ? bytesLabel(totals.bytes) : totals.checked ? '暂未读到大小' : '尚未统计'}
          {!!totals.measured && totals.partial && <small>部分统计</small>}</strong>}
      </div>
      <div>
        {flight ? <button type="button" className="secondary" disabled={flight.opening} onClick={stop}>
          {flight.opening ? '正在打开…' : '停止检查'}</button> : !!entries.length &&
          <button type="button" className="primary" onClick={()=>void check(targets())}>{totals.checked ? '重新检查全部' : '检查并统计'}</button>}
        <button type="button" disabled={!!flight} onClick={()=>void load()}>刷新列表</button>
      </div>
    </div>}
    {message && <p role="status">{message}</p>}
    {!!entries.length && <>
      <p className="copy-progress" role="status">{flight && !flight.opening ? '正在检查 · ' : ''}
        {totals.checked || flight ? '已检查 '+totals.checked+'/'+entries.length+' 份，已统计 '+totals.measured+' 份。' : '按需检查文件改动和大小。'}
        统计包含隐藏文件，跳过链接。</p>
      <p className="copy-retain"><Glyph name="lock"/><span><strong>清理建议</strong>
        {queued ? '队列中还有这个项目的任务，请保留副本。' :
          '保留已登记的副本。即使没有改动，移除也会影响任务访问或路径修复。'}
        {totals.checked > 0 && (totals.modified > 0 || totals.attention > 0) &&
          '其中 '+[totals.modified && totals.modified+' 份有变化',totals.attention && totals.attention+' 份需核对'].filter(Boolean).join('，')+'。'}</span></p>
      {totals.checked > 0 && <div className="copy-filters" role="group" aria-label="按任务筛选副本">
        {filters.map(([key,label])=><button type="button" key={key} aria-pressed={filter === key}
          onClick={()=>setFilter(key)}>{label} {matches[key].length}</button>)}
      </div>}
      {visible.map(group=><CopyTask key={group.id} group={group} results={results} flight={flight}
        check={check} canOpen={canOpen} viewTask={viewTask} restored={restored} versions={item=>setSelection({group,item})}/>)}
      {!visible.length && <p>没有符合筛选条件的任务。</p>}
    </>}
    {groups && !groups.length && <p className="manager-empty">这个项目还没有任务。准备工作区后，可以在这里查看副本。</p>}
    {pending.length > 0 && filter==='all' && <details className="copy-pending" open={!entries.length}>
      <summary>尚未登记副本 · {pending.length} 个任务</summary>
      {pending.map(group=><div key={group.id}><span>{group.title}
        <small>{group.status === 'awaiting_approval' ? '等待确认' : group.status === 'preparing' ? '正在准备' :
          '请在任务中核对准备进度，保留可能已创建的目录。'}</small></span>
        {viewTask && <button type="button" onClick={()=>viewTask(group.id)}>查看任务</button>}
      </div>)}
    </details>}
    {selection && <CopyVersionsDialog url={base} path={path} item={selection.item} name={copyName(selection.item)}
      group={selection.group} queued={queued} close={()=>setSelection(undefined)} restored={count=>{
        const {group,item} = selection
        setSelection(undefined)
        setFilter('all')
        void check([{taskId:group.id,key:item.key}],false,{key:item.key,count})
      }}/>}
  </section>
}
