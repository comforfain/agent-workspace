import {useEffect,useRef,useState} from 'react'
import type {ArchiveInfo,CopyEntry,CopyGroup,CopyVersion,CopyVersions} from '../shared/project-copies'
import {api} from './api'
import {bytesLabel} from './file-size'
import {Glyph} from './workspace-art'
import './copy-versions.css'

type Changes = NonNullable<CopyVersions['draft']>
type Review = {source:'base';hash:string} | {source:CopyVersion['source'];hash:string;label:string;changes:Changes}
const status = {added:'新增',modified:'修改',deleted:'删除'}

function ChangeList({changes}:{changes:Changes}) {
  const deleted = changes.files.filter(item=>item.status === 'deleted').length
  return <div className="version-files">
    <strong>{changes.files.length} 项改动 · {bytesLabel(changes.bytes)}{!!deleted && ' · 含 '+deleted+' 项删除'}</strong>
    <ul aria-label="改动文件">{changes.files.map(file=><li key={file.path}>
      <span data-kind={file.status}>{status[file.status]}</span><bdi>{file.path}</bdi>
    </li>)}</ul>
  </div>
}

export function VersionPanel({data,busy,queued,archive,download,select}:{
  data:CopyVersions;busy:boolean;queued:boolean;archive:()=>void;download:(item:CopyVersion)=>void;select:(item?:CopyVersion)=>void
}) {
  const {versions,missing,blocked,draft} = data
  const saved = draft && versions.some(item=>item.source === 'archive' && item.hash === draft.hash)
  const canRestore = missing && !blocked
  return <>
    {data.warning && <p className="manager-note">{data.warning}</p>}
    {missing && <h3>副本目录缺失</h3>}
    {blocked && <p className={missing ? 'manager-note' : ''}>{blocked}</p>}
    {canRestore && <p>{versions.length
      ? '可选一版已保存的改动恢复到原位置，也可以只重建初始文件。'
      : '没有找到可用的改动快照。只能重建任务开始时的文件，无法找回未保存的改动。'}</p>}
    {draft && <>
      <h3>当前副本的改动</h3>
      <ChangeList changes={draft}/>
      {saved ? <p className="manager-success">这版改动已在本机归档，可在下方下载。</p> : <>
        <p>只将清单里的改动保存在本机，原项目和副本保持不变。归档未加密，不含被 Git 忽略的文件和空目录。</p>
        <button type="button" className="primary" disabled={busy || queued} onClick={archive}>确认保存归档</button>
      </>}
    </>}
    {!!versions.length && <section className="version-list">
      <h3>已保存的改动</h3>
      {versions.map(item=><div key={item.hash}>
        <div><strong>{item.label}</strong>
          <small>{item.createdAt && new Date(item.createdAt).toLocaleString('zh-CN',{hour12:false})+' · '}
            {item.files} 项 · {bytesLabel(item.bytes)} · {item.hash.slice(0,8)}</small></div>
        <div><button type="button" disabled={busy} onClick={()=>download(item)}>下载 ZIP</button>
          {canRestore && <button type="button" className="secondary" disabled={busy || queued}
            onClick={()=>select(item)}>核对这版</button>}</div>
      </div>)}
    </section>}
    {canRestore && <button type="button" className="secondary" disabled={busy || queued}
      onClick={()=>select()}>仅重建初始版本</button>}
    {!missing && !versions.length && !draft && <p>暂无可下载的改动。</p>}
  </>
}

export function RestoreReview({review,blocked,back,confirm}:{
  review:Review;blocked:boolean;back:()=>void;confirm:()=>void
}) {
  const [agreed,setAgreed] = useState(false)
  const base = review.source === 'base'
  return <>
    <h3>{base ? '仅重建初始版本' : '恢复改动 · '+review.label+' · '+review.hash.slice(0,8)}</h3>
    {!base && <ChangeList changes={review.changes}/>}
    <p className="manager-note">{base ? '只恢复任务开始时的文件，不会带回后续改动。' :
      '先重建初始文件，再在新副本中应用以上改动。未归档的内容无法找回。'}</p>
    <p>工作台会在原位置重新登记 Git 工作树。原项目文件、其他副本和采用记录保持不变。若位置已被占用，操作会停止。</p>
    <label><input type="checkbox" checked={agreed} disabled={blocked} onChange={e=>setAgreed(e.target.checked)}/>
      我已核对位置，确认原副本缺失并同意按所选版本重建。</label>
    <div className="dialog-actions">
      <button type="button" className="secondary" disabled={blocked} onClick={back}>返回</button>
      <button type="button" className="primary" disabled={!agreed || blocked} onClick={confirm}>
        {base ? '确认重建初始副本' : '确认恢复这版'}</button>
    </div>
  </>
}

export async function downloadZip(url:string,body:object,hash:string,signal:AbortSignal) {
  signal.throwIfAborted()
  const response = await fetch('/api'+url+'/download',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal,redirect:'error',
  })
  signal.throwIfAborted()
  if (!response.ok) {
    const info = await response.json().catch(()=>null)
    throw new Error(info?.message || info?.error?.message || info?.error || '无法下载这版改动。')
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (type !== 'application/zip') throw new Error('未收到归档文件。')
  const blob = await response.blob()
  signal.throwIfAborted()
  if (!blob.size) throw new Error('归档文件为空，请重试。')
  // hash 标识文件快照，不能用于校验服务端临时生成的 ZIP 字节。
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'copy-changes-'+hash.slice(0,12)+'.zip'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),30_000)
}

export function CopyVersionsDialog({url,path,group,item,name,queued,close,restored}:{
  url:string;path:string;group:CopyGroup;item:CopyEntry;name:string;queued:boolean;close:()=>void;restored:(count:number)=>void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const request = useRef<AbortController|null>(null)
  const writing = useRef(false)
  const [data,setData] = useState<CopyVersions>()
  const [review,setReview] = useState<Review>()
  const [error,setError] = useState('')
  const [progress,setProgress] = useState('')
  const target = {path,taskId:group.id,key:item.key}
  const busy = !!progress

  async function run(label:string,write:boolean,work:(signal:AbortSignal)=>Promise<void>) {
    if (request.current || (write && queued)) return
    const controller = new AbortController()
    request.current = controller
    writing.current = write
    setProgress(label)
    setError('')
    try {
      await work(AbortSignal.any([controller.signal,AbortSignal.timeout(write ? 120_000 : 45_000)]))
    } catch (reason) {
      if (controller.signal.aborted) return
      // 写入可能已完成。丢失回执后只允许重新读取，不能用旧确认再次提交。
      if (write) {setReview(undefined);setData(undefined)}
      setError(reason instanceof Error && !(reason instanceof TypeError) && reason.name !== 'TimeoutError'
        ? reason.message : write ? '未收到操作结果。请先重新检查副本，再决定是否重试。' : '未能读取这版改动，请检查本机连接。')
    } finally {
      if (request.current === controller) {
        request.current = null
        writing.current = false
        setProgress('')
      }
    }
  }
  function load() {
    void run('正在核对副本和历史记录…',false,async signal=>{
      const result = await api<CopyVersions>(url+'/versions',target,signal)
      if (!signal.aborted) setData(result)
    })
  }
  useEffect(()=>{
    const node = dialog.current!
    node.showModal()
    load()
    return ()=>{request.current?.abort();request.current=null;node.close()}
  },[])
  function select(version?:CopyVersion) {
    if (!data || busy || queued) return
    setError('')
    if (!version) return setReview({source:'base',hash:data.baseCommit})
    const {source,hash,label} = version
    void run('正在核对改动文件…',false,async signal=>{
      const changes = await api<Changes>(url+'/preview',{...target,source,hash},signal)
      if (!signal.aborted) setReview({source,hash,label,changes})
    })
  }
  function archive() {
    if (!data?.draft) return
    const hash = data.draft.hash
    void run('正在保存归档…',true,async signal=>{
      const info = await api<ArchiveInfo>(url+'/archive',{...target,hash,confirm:true},signal)
      setData({...data,versions:[{...info,label:'本机归档',source:'archive'},...data.versions.filter(v=>v.hash !== hash)]})
    })
  }
  function restore() {
    if (!review) return
    const {source,hash} = review
    void run('正在重建并检查文件…',true,async signal=>{
      const result = await api<{restored:number}>(url+'/restore',{...target,source,hash,confirm:true},signal)
      if (!signal.aborted) restored(result.restored)
    })
  }
  return <dialog ref={dialog} className="copy-versions" aria-labelledby="versions-title"
    onCancel={event=>{event.preventDefault();event.stopPropagation();if (!writing.current) close()}}>
    <header className="dialog-heading">
      <h2 id="versions-title">{review ? '确认恢复' : '归档与恢复'} · {name}</h2>
      <button type="button" className="plain-icon" aria-label="关闭归档与恢复" disabled={writing.current} onClick={close}>
        <Glyph name="close"/></button>
    </header>
    <div className="version-body">
      <div className="version-location"><strong>{group.title}</strong>{data && ' · 初始版本 '+data.baseCommit.slice(0,8)}
        <small dir="auto">{item.path}</small></div>
      {queued && <p className="manager-note">此项目还有排队中的任务，结束后才能归档或恢复。</p>}
      {error && <p className="manager-error" role="alert">{error}</p>}
      {busy && <p role="status">{progress}</p>}
      {review ? <RestoreReview review={review} blocked={busy || queued} back={()=>setReview(undefined)} confirm={restore}/> :
        data ? <VersionPanel data={data} queued={queued} busy={busy} archive={archive} select={select}
          download={({source,hash})=>void run('正在核对并打包…',false,signal=>downloadZip(url,{...target,source,hash},hash,signal))}/> :
          !busy && <button type="button" className="secondary" onClick={load}>重新检查</button>}
    </div>
  </dialog>
}
