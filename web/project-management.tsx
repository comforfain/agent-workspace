import {useEffect, useRef, useState} from 'react';
import {api, type Project, type Workspace} from './api';
import {folderPath, FolderPickerButton, FolderPickerHelp, pickProjectFolder} from './project-start';
import {projectLocations} from './project-locations';
import {Glyph} from './workspace-art';
import {ended, type QueueItem} from './task-queue';
import {ProjectCopies} from './project-copies';
import {sizeLabel} from './file-size';
import type {FileSize} from '../shared/project-copies';
import './project-management.css';

export {sizeLabel};

type Info = {path:string; location:'available'|'missing'|'unavailable'; tasks:number; sessions:number; busy:boolean};
type Change = {action:'remove'|'restore'} | {action:'relink'; path:string};
type Operation = 'checking'|'picking'|'opening'|'scanning';
const endpoint = (project:Project) => '/projects/' + encodeURIComponent(project.id);
const integer = new Intl.NumberFormat('zh-CN');

export function managementBlocked(info:Info, queued:boolean) {
  if (queued) return '当前标签页的任务队列中还有这个项目。请先处理队列中的任务。';
  if (info.busy) return '项目正在使用中。请等任务或会话结束后重新检查。';
  return '';
}

export function ProjectStatus({info}:{info:Info}) {
  return <div className="manager-status">
    <span data-location={info.location}><i className="dot"/>{info.location === 'available' ? '路径正常'
      : info.location === 'missing' ? '找不到文件夹' : '暂时无法访问'}</span>
    <span>{integer.format(info.tasks)} 条任务</span>
    <span>{integer.format(info.sessions)} 个会话</span>
  </div>;
}

function ProjectPanel({project,removed,canPick,canOpen,queued,writing,change,clearFeedback,viewTask}:{
  project:Project; removed:boolean; canPick:boolean; canOpen:boolean; queued:boolean; writing:boolean; change:(value:Change)=>void;
  clearFeedback:()=>void;
  viewTask?:(id:string)=>void;
}) {
  const [info,setInfo] = useState<Info>();
  const [size,setSize] = useState<FileSize>();
  const [copies,setCopies] = useState(false);
  const [operation,setOperation] = useState<Operation>();
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [removing,setRemoving] = useState(false);
  const [input,setInput] = useState('');
  const [confirmed,setConfirmed] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const busy = !!operation || writing;
  const path = folderPath(input);
  const blocked = info && !removed ? managementBlocked(info,queued) : '';
  const url = endpoint(project);

  function cancel() {
    controller.current?.abort();
    controller.current = null;
    setOperation(undefined);
  }
  function clearMessages() {
    clearFeedback();
    setError('');
    setNotice('');
  }
  function editPath(next:string) {
    clearMessages();
    setInput(next);
    setConfirmed(false);
  }
  async function run(action:Operation, initial=false) {
    if (controller.current || (writing && action !== 'checking')) return;
    const request = new AbortController();
    controller.current = request;
    setOperation(action);
    if (!initial) clearMessages();
    const signal = AbortSignal.any([request.signal,AbortSignal.timeout(15_000)]);
    try {
      if (action === 'checking') {
        setInfo(undefined);
        setSize(undefined);
        setRemoving(false);
        setConfirmed(false);
        const value = await api<Info>(url+'/location',undefined,signal);
        if (value.path !== project.path) throw new Error('项目位置已变化，请刷新工作台。');
        if (!request.signal.aborted) setInfo(value);
      } else if (action === 'picking') {
        const selection = await pickProjectFolder(request.signal);
        if (request.signal.aborted) return;
        if (selection.path) editPath(selection.path);
        else setNotice('已取消选择，保留原来的输入。');
      } else if (action === 'scanning') {
        const result = await api<FileSize>(url+'/size',{path:project.path},signal);
        if (!request.signal.aborted) setSize(result);
      } else {
        await api(url+'/open-folder',{path:project.path},signal);
        if (!request.signal.aborted) setNotice('已请求文件资源管理器打开项目文件夹。');
      }
    } catch (reason) {
      if (request.signal.aborted) return;
      setError(reason instanceof Error && reason.name === 'TimeoutError' ? '操作超时，请检查磁盘连接后重试。'
        : reason instanceof Error && !(reason instanceof TypeError) ? reason.message : '未能连接工作台，请稍后重试。');
    } finally {
      if (controller.current === request) {
        controller.current = null;
        setOperation(undefined);
      }
    }
  }
  // 外层以编号、路径和移除状态区分面板。切换项目时中止上一个目录的读取或系统选择。
  useEffect(() => {
    void run('checking',true);
    return () => { controller.current?.abort(); controller.current = null; };
  },[]);

  return <section className="manager-panel" aria-label="项目详情">
    <div className="manager-panel-heading">
      <h3><Glyph name="folder"/><bdi>{project.name}</bdi></h3>
      <div className="manager-views" role="group" aria-label="项目管理视图">
        <button type="button" aria-pressed={!copies} onClick={()=>setCopies(false)}>项目概况</button>
        <button type="button" aria-pressed={copies} disabled={busy && operation !== 'checking'}
          onClick={()=>{clearMessages();setRemoving(false);setConfirmed(false);setCopies(true);}}>任务副本</button>
      </div>
    </div>
    {copies ? <ProjectCopies url={url} path={project.path} canOpen={canOpen} queued={queued} viewTask={viewTask}/> : <>
    <p className="manager-path" dir="auto">{info?.location === 'missing' && '原位置 · '}{project.path}</p>
    {info && <ProjectStatus info={info}/>}
    {operation === 'checking' && <p role="status">正在检查项目位置…</p>}
    <div className="manager-buttons">
      {info?.location === 'available' && canOpen &&
        <button type="button" className="primary" disabled={busy} onClick={()=>void run('opening')}>
          <Glyph name="arrow"/>{operation === 'opening' ? '正在打开…' : '打开文件夹'}
        </button>}
      {operation !== 'checking' && <button type="button" className="secondary" disabled={busy}
        onClick={()=>void run('checking')}>重新检查</button>}
    </div>
    {info?.location === 'available' && <section className="manager-size" aria-label="项目占用空间">
      <div>
        <strong>项目文件大小</strong>
        {operation === 'scanning' ? <button type="button" onClick={cancel}>停止统计</button> :
          <button type="button" disabled={busy} onClick={()=>void run('scanning')}>{size ? '重新统计' : '统计大小'}</button>}
      </div>
      <p role="status">{operation === 'scanning' ? '正在统计文件…' : size ? sizeLabel(size) : '尚未统计'}</p>
      <small>{size?.partial && '有些文件未能读到，或已达到统计上限。'}包含此目录下的隐藏文件和依赖，跳过链接。存放在其他位置的副本另计。</small>
    </section>}
    {info?.location === 'unavailable' && <p className="manager-note">请检查磁盘连接、文件夹权限和原路径。能确认原目录已移走时，才可以重新关联。</p>}
    {blocked && <p className="manager-note">{blocked}</p>}
    {info?.location === 'missing' && !removed && !removing && <section className="manager-relink">
      <strong>修复项目路径</strong>
      <p>如果你移动或重命名了项目，请选回同一个项目的根文件夹。</p>
      <label htmlFor="manager-path">新位置</label>
      <div className="open-project-field">
        <input ref={field} id="manager-path" value={input} disabled={busy || !!blocked} maxLength={8192} autoComplete="off"
          placeholder="粘贴完整的项目路径" onChange={e=>editPath(e.target.value)}/>
        {canPick && !blocked && <FolderPickerButton state={operation === 'picking' ? 'picking' : busy ? 'adding' : undefined}
          browse={()=>void run('picking')}/>}
      </div>
      {canPick && !blocked && <FolderPickerHelp state={operation === 'picking' ? 'picking' : undefined}
        manual={()=>{cancel();requestAnimationFrame(()=>field.current?.focus());}}/>}
      {path && <p className="manager-path" dir="auto">{path}</p>}
      <label className="manager-agree"><input type="checkbox" disabled={busy || !!blocked || !path || path === project.path}
        checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>确认这是同一个项目，保留原来的会话和任务</label>
      <button type="button" className="primary" disabled={busy || !!blocked || !confirmed || !path || path === project.path}
        onClick={()=>change({action:'relink',path})}>确认修复路径</button>
    </section>}
    {error && <p role="alert" className="manager-error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {removed ? <footer>
      <p>恢复后可从首页和左栏继续查看项目、会话和任务。{info?.location === 'missing' && '恢复后可修复路径。'}</p>
      <button type="button" className="primary" disabled={busy} onClick={()=>change({action:'restore'})}>恢复到列表</button>
    </footer> : info && <footer>
      {removing ? <>
        <strong>从项目列表移除「{project.name}」？</strong>
        <p>项目和最近任务会从首页及左栏收起。电脑上的文件、会话和任务记录都会保留，可在「已移除」中恢复。</p>
        <div className="manager-buttons">
          <button type="button" className="secondary" disabled={writing} onClick={()=>{clearMessages();setRemoving(false);}}>取消</button>
          <button type="button" className="manager-confirm" disabled={busy || !!blocked} onClick={()=>change({action:'remove'})}>确认移除</button>
        </div>
      </> : <button type="button" className="manager-remove" disabled={busy || !!blocked} onClick={()=>{clearMessages();setRemoving(true);}}>从列表移除</button>}
    </footer>}
    </>}
  </section>;
}

export function ProjectManager({workspace,current,queue,close,refresh,onRemoved,onTask}:{
  workspace:Workspace; current?:Project; queue:QueueItem[]; close:()=>void; refresh:()=>Promise<void>; onRemoved:(id:string)=>void;
  onTask?:(project:Project,id:string)=>void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lock = useRef(false);
  const removed = workspace.removedProjects ?? [];
  const [showRemoved,setShowRemoved] = useState(!workspace.projects.length);
  const [selected,setSelected] = useState(current?.id);
  const [query,setQuery] = useState('');
  const [saving,setSaving] = useState('');
  const [message,setMessage] = useState('');
  const [error,setError] = useState('');
  const items = showRemoved ? removed : workspace.projects;
  const locations = projectLocations(items);
  const filter = query.trim().toLowerCase();
  const results = filter ? items.filter(p=>p.path.toLowerCase().includes(filter) || p.name.toLowerCase().includes(filter)) : items;
  const project = results.find(p=>p.id === selected) ?? results[0];
  const writing = !!saving;
  useEffect(()=>{
    const node = dialog.current!;
    node.showModal();
    return ()=>node.close();
  },[]);
  function clearFeedback() {
    setMessage('');
    setError('');
  }
  function select(id?:string) {
    setSelected(id);
    clearFeedback();
  }
  function switchList(next:boolean) {
    if (next === showRemoved) return;
    setShowRemoved(next);
    setQuery('');
    select();
  }
  async function change(value:Change) {
    if (!project || lock.current) return;
    lock.current = true;
    setSaving(value.action === 'relink' ? '正在核对原项目和任务副本…' : '正在更新列表…');
    clearFeedback();
    try {
      const url = endpoint(project);
      if (value.action === 'relink') {
        const updated = await api<Project>(url+'/relink',{path:value.path,previousPath:project.path,confirm:true},AbortSignal.timeout(120_000));
        setSelected(updated.id);
        setQuery('');
        setMessage('已修复「'+updated.name+'」的项目路径。');
      } else {
        const remove = value.action === 'remove';
        await api(url+'/visibility',{path:project.path,removed:remove,confirm:true},AbortSignal.timeout(15_000));
        if (remove) onRemoved(project.id);
        setMessage(remove ? '已移除「'+project.name+'」，可在「已移除」中恢复。' : '已恢复「'+project.name+'」。');
        setQuery('');
        setSelected(remove ? undefined : project.id);
        setShowRemoved(false);
      }
    } catch (reason) {
      setError(reason instanceof TypeError || (reason instanceof Error && reason.name === 'TimeoutError')
        ? '未收到操作结果。请恢复连接后先核对项目列表和路径。' : reason instanceof Error ? reason.message : '未能更新项目。');
    } finally {
      // 工作台也会推送状态。即使回执丢失，也只重新读取，不重放确认操作。
      lock.current = false;
      setSaving('');
      void refresh();
    }
  }
  return <dialog ref={dialog} className="project-manager" aria-labelledby="manage-title"
    onCancel={event=>{event.preventDefault(); if (!lock.current) close();}}>
    <header className="dialog-heading">
      <h2 id="manage-title">项目管理</h2>
      <button type="button" className="plain-icon" disabled={writing} aria-label="关闭项目管理" onClick={close}><Glyph name="close"/></button>
    </header>
    <div className="manager-body">
      <div className="manager-list">
        <div className="manager-filters" role="group" aria-label="项目列表范围">
          <button type="button" disabled={writing} aria-pressed={!showRemoved} onClick={()=>switchList(false)}>本地项目 <span>{workspace.projects.length}</span></button>
          <button type="button" disabled={writing} aria-pressed={showRemoved} onClick={()=>switchList(true)}>已移除 <span>{removed.length}</span></button>
        </div>
        {(items.length>5 || query) && <input type="search" disabled={writing} value={query} aria-label="按名称或路径查找项目"
          placeholder="搜索名称或路径" onChange={e=>{setQuery(e.target.value);select();}}/>}
        <div className="manager-choices">
          {results.map(item=><button type="button" key={item.id} disabled={writing} title={item.path}
            aria-label={item.name+' · '+item.path} aria-pressed={project?.id === item.id} onClick={()=>select(item.id)}>
            <Glyph name="folder"/><span><strong>{item.name}</strong><small dir="auto">{locations.get(item.id) || item.path}</small></span>
          </button>)}
        </div>
      </div>
      <div className="manager-detail" key={JSON.stringify([project?.id,project?.path,showRemoved])}>
        {(saving || message) && <p className="manager-success" role="status">{saving || message}</p>}
        {error && <p className="manager-error" role="alert">{error}</p>}
        {project ? <ProjectPanel project={project} removed={showRemoved}
          viewTask={!showRemoved && onTask ? id=>{close();onTask(project,id);} : undefined}
          queued={queue.some(item=>item.projectId === project.id && !ended(item))} writing={writing} change={value=>void change(value)}
          canPick={!!workspace.canPickFolder} canOpen={!!workspace.canOpenFolder} clearFeedback={clearFeedback}/> :
          <p className="manager-empty">{filter ? '没有找到匹配的项目。' : showRemoved ? '还没有移除过项目。'
            : removed.length ? '本地列表已空。点击「已移除」可以恢复项目。' : '添加项目后，就可以在这里管理。'}</p>}
      </div>
    </div>
  </dialog>;
}
