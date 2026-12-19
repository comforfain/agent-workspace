import {Fragment, useId, useLayoutEffect, useMemo, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {fileChanges, fileKinds, type ChangedFile, type TextPart} from './file-changes'
import {Glyph} from './workspace-art'
import './change-compare.css'

type Props = {files:ChangedFile[]; slot?:string}

// 仅弱化最简单的成对标签，保留整行原文。含属性、嵌套标签等情况直接按纯文本显示。
function readableLine(line:string) {
  const match = /^(\s*<(h[1-6]|p|li|span|button|label|title)>)([^<>]+)(<\/\2>\s*)$/i.exec(line)
  return match ? <><span>{match[1]}</span>{match[3]}<span>{match[4]}</span></> : line
}

function TextSide({part,before,file}: {part:TextPart; before:boolean; file:ChangedFile}) {
  const {line,lines,noNewline} = part
  const {status,path} = file
  const html = /\.html?$/i.test(path)
  const absent = before ? status === 'added' ? '当时没有这个文件' : '这段是新增的'
    : status === 'deleted' ? '文件已删除' : '这段已删除'
  return <div className={before ? 'text-before' : 'text-after'}>
    <div><strong>{before ? '改动前' : '改动后'}</strong>
      {!!lines.length && <span>第 {line}{lines.length > 1 && '–'+(line+lines.length-1)} 行</span>}
    </div>
    {lines.length ? <>
      <pre>{lines.map((text,i)=><Fragment key={i}>{html ? readableLine(text) : text}
        {(i < lines.length-1 || text === '') && '\n'}</Fragment>)}</pre>
      {!lines.some(text=>text.trim()) && <small>仅有空白或空行</small>}
      {noNewline && <small>文件末尾没有换行</small>}
    </> : <p>{absent}</p>}
  </div>
}

export function FileComparison({file}: {file:ChangedFile}) {
  const {blocks,reason} = useMemo(()=>fileChanges(file),[file])
  return <section className="change-content" aria-label="文件改动" tabIndex={0}>
    <header aria-live="polite">
      <span data-status={file.status}>{fileKinds[file.status]}</span>
      <bdi>{file.path}</bdi>
      {!!blocks.length && <small>{blocks.length} 处改动</small>}
    </header>
    {reason ? <p className="change-unavailable"><Glyph name="attention"/>{reason}</p> :
      blocks.map(({before,after},index)=><div className="change-block" key={index}>
        <TextSide before part={before} file={file}/>
        <TextSide before={false} part={after} file={file}/>
      </div>)}
  </section>
}

function CompareDialog({files,slot,close}:Props & {close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [selected,select] = useState(()=>files.find(file=>file.status === 'modified' &&
    !file.truncated && file.patch?.includes('@@ -'))?.path ?? files[0].path)
  const file = files.find(item=>item.path === selected) ?? files[0]
  useLayoutEffect(()=>{
    const node = dialog.current!
    node.showModal()
    return ()=>node.close()
  },[])
  return <dialog ref={dialog} className="change-compare" aria-labelledby={title}
    onCancel={event=>{event.preventDefault();close()}}>
    <header>
      <div>
        <h2 id={title}>{slot && '方案 '+slot+' · '}改动前后</h2>
        <p>对照任务开始时的基准版本和本轮保存的结果。只显示改动片段，实际文件可能已有变化。</p>
      </div>
      <button type="button" onClick={close}><Glyph name="close"/>关闭</button>
    </header>
    <div className="change-body">
      {files.length > 1 && <div className="change-files" role="group" aria-label="选择要对照的文件">
        <strong>改动的文件 · {files.length}</strong>
        {files.map(item=><button type="button" key={item.path} aria-pressed={file.path === item.path}
          onClick={()=>select(item.path)}>
          <span data-status={item.status}>{fileKinds[item.status]}</span>
          <bdi>{item.path}</bdi>
        </button>)}
      </div>}
      <FileComparison key={file.path} file={file}/>
    </div>
  </dialog>
}

// 只在打开后读取选中文件的文字，关闭时移除内容，不发请求或执行文件里的代码。
export function ChangeCompare({files,slot}:Props) {
  const [open,setOpen] = useState(false)
  return <>
    <button type="button" aria-haspopup="dialog" aria-label={slot ? '查看方案 '+slot+' 的改动前后' : undefined}
      onClick={()=>setOpen(true)}><Glyph name="panel"/>查看改动前后</button>
    {open && createPortal(<CompareDialog files={files} slot={slot} close={()=>setOpen(false)}/>,document.body)}
  </>
}
