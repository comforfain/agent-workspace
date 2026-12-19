import {createContext, useContext, useId, useLayoutEffect, useRef, useState} from 'react'
import type {Competition} from '../server/competition-store'
import type {MergeReceipt} from '../shared/merge'
import {archiveUrl, readArchive} from './result-archive'
import {openResultFolder, type ResultFolder} from './result-folder'
import {Glyph} from './workspace-art'
import './result-files.css'

type Workspace = {slot:string; path:string; branch:string}
type Location = {
  project: ResultFolder['project']
  task:{id:string; projectId:string; workspaces:Workspace[]}
  canOpenFolder:boolean
}
export const FileLocation = createContext<Location | null>(null)
type FileProps = {
  taskId:string; projectId?:string; slots:string[]; competition?:Competition; archiveHash?:string
  state?:MergeReceipt['status']|'unknown'; disabled?:boolean
}

function useFileAction() {
  const pending = useRef<AbortController | null>(null)
  const [action,setAction] = useState('')
  const [message,setMessage] = useState<{text:string;error?:boolean}>()
  useLayoutEffect(()=>()=>{pending.current?.abort();pending.current=null},[])
  async function run(label:string, work:(signal:AbortSignal)=>Promise<string>) {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    setAction(label)
    setMessage(undefined)
    try {
      const text = await work(AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]))
      if (!request.signal.aborted) setMessage({text})
    } catch (error) {
      if (!request.signal.aborted) setMessage({error:true,text:error instanceof Error && error.name === 'TimeoutError'
        ? '读取文件超时，请检查本机工作台连接后重试。'
        : error instanceof Error && !(error instanceof TypeError) ? error.message : '操作未完成，请检查工作台连接后重试。'})
    } finally {
      if (!request.signal.aborted) {pending.current = null;setAction('')}
    }
  }
  const notice = message && <span className="file-notice" role={message.error ? 'alert' : 'status'}>{message.text}</span>
  return {run,action,notice}
}

export function ArchiveLink({taskId,hash,draft}: {taskId:string;hash:string;draft?:boolean}) {
  const {run,action,notice} = useFileAction()
  const href = archiveUrl(taskId,hash)
  if (!href) return null
  return <div className="result-archive">
    <a download href={href} aria-disabled={!!action} onClick={event=>{
      event.preventDefault()
      void run('download',async signal=>{
        const file = await readArchive(taskId,hash,signal)
        signal.throwIfAborted()
        const link = document.createElement('a')
        const url = URL.createObjectURL(file)
        try {
          link.href = url
          link.download = 'changes-'+hash.slice(0,12)+'.zip'
          link.click()
        } finally { setTimeout(()=>URL.revokeObjectURL(url),30_000) }
        return '已交给浏览器下载，请在下载记录中查看。'
      })
    }}><Glyph name="download"/>{action ? '正在核对改动包…' : draft ? '下载继续修改前的备份' : '下载这版改动'}</a>
    <span>ZIP 包含新增、修改的文件，删除项仅列在清单中。</span>
    {notice}
  </div>
}

// 任务登记决定 A、B 的位置，融合版 C 来自同一任务的候选记录。打开前服务端会再次核对。
function folderTargets({task,project}:Location, {slots,competition,state}:FileProps) {
  if (state) return state === 'unknown' ? [] : [{project}]
  const folders:ResultFolder[] = []
  for (const slot of new Set(slots)) {
    if (!['A','B','C'].includes(slot)) continue
    const candidates = competition?.candidates.filter(item=>item.slot === slot)
    const registered = slot === 'C' ? candidates : task.workspaces.filter(item=>item.slot === slot)
    if (registered?.length !== 1) continue
    const {path,branch} = registered[0]
    if (!path || !branch || path === project.path) continue
    if (candidates && (candidates.length !== 1 || candidates[0].kind !== (slot === 'C' ? 'fusion' : 'implementation') ||
        candidates[0].path !== path || candidates[0].branch !== branch)) continue
    folders.push({project,copy:{taskId:task.id,slot,path,branch}})
  }
  return folders
}

function FolderButtons({targets,canOpen,disabled}: {targets:ResultFolder[];canOpen:boolean;disabled?:boolean}) {
  const [expanded,expand] = useState(!canOpen)
  const id = useId()
  const {run,action,notice} = useFileAction()
  const options = targets.map(target=>({target,name:target.copy ? ' '+target.copy.slot+' 副本' : '原项目',
    path:target.copy?.path ?? target.project.path}))
  return <div className="result-folders">
    {canOpen && options.map(({target,name})=><button type="button" key={name} disabled={disabled || !!action}
      onClick={()=>void run(name,async signal=>{
        await openResultFolder(target,signal)
        return '已请求文件资源管理器打开'+name+'。'
      })}>
      <Glyph name="folder"/>{action === name ? '正在打开…' : '打开'+name}
    </button>)}
    {canOpen && <button type="button" className="file-path-toggle" aria-controls={id} aria-expanded={expanded}
      onClick={()=>expand(!expanded)}>{expanded ? '收起路径' : '查看路径'}<Glyph name="down"/></button>}
    {notice}
    {expanded && <div id={id} className="file-paths">{options.map(({name,path})=><div key={name}>
      <strong>{name}</strong><code dir="ltr">{path}</code>
      <button type="button" disabled={!!action} aria-label={'复制'+name+'路径'} onClick={()=>void run('copy',async()=>{
        try { await navigator.clipboard.writeText(path) }
        catch { throw new Error('复制失败，请选中路径手动复制。') }
        return '已复制'+name+'路径。'
      })}>复制路径</button>
    </div>)}</div>}
  </div>
}

export function ResultFiles(props:FileProps) {
  const location = useContext(FileLocation)
  const {taskId,projectId,competition,state,archiveHash,disabled} = props
  if ((location && (location.task.id !== taskId || location.task.projectId !== location.project.id ||
      (projectId && location.project.id !== projectId))) || (competition && competition.taskId !== taskId)) return null
  const targets = location ? folderTargets(location,props) : []
  const archive = !competition && archiveHash && archiveUrl(taskId,archiveHash)
  if (!targets.length && !archive) return null
  return <section className="result-files" aria-label="成果文件">
    {!!targets.length && location && <FolderButtons key={JSON.stringify(targets)}
      targets={targets} canOpen={location.canOpenFolder} disabled={disabled}/>}
    {archive && archiveHash && <div className="result-package">
      {state && state !== 'unknown' && <strong>任务结束时的副本</strong>}
      <ArchiveLink key={archive} taskId={taskId} hash={archiveHash}/>
    </div>}
  </section>
}
