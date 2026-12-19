import {useEffect, useRef, useState, type FormEvent} from 'react';
import {api, type Project, type Workspace} from './api';
import {isWindowsProjectPath, projectNameError} from '../shared/project-name';
import {Glyph} from './workspace-art';
import {HomeLandscape} from './home-landscape';
import {homePageSize, homeRows, useHomeTasks} from './home-tasks';
import {historyFilters, prioritizeTasks, type HistoryFilter} from './project-history';
import {TaskOrder} from './task-order';
import {projectLocations} from './project-locations';
import './project-start.css';

// 记住的项目不存在时重新选择，避免误把另一个项目的目录作为发送目标。
export function currentProject(workspace: Pick<Workspace, 'projects' | 'defaultProjectPath'> | null, id: string | null) {
  if (!workspace) return undefined;
  return id ? workspace.projects.find(item => item.id === id)
    : workspace.projects.find(item => item.path === workspace.defaultProjectPath);
}

export function folderPath(input: string) {
  const path = input.trim();
  // 文件资源管理器的“复制文件地址”会在路径外面加一对引号。
  if (path.length >= 2 && (path[0] === '"' || path[0] === "'") && path.at(-1) === path[0]) return path.slice(1, -1);
  return path;
}

export function ProjectLocation({project, onAdd, disabled}: {project: Project; onAdd?: () => void; disabled?: boolean}) {
  return <div className="project-location">
    <Glyph name="folder"/><span title={project.path} dir="auto">{project.path}</span>
    {onAdd && <button type="button" onClick={onAdd} disabled={disabled}>打开其他项目</button>}
  </div>;
}

function SplitPreview() {
  return <svg viewBox="0 0 122 76" width="122" height="76" fill="none" aria-hidden="true">
    <g transform="rotate(-6 42 36)">
      <rect x="5" y="5" width="74" height="60" rx="8" fill="#fff" stroke="#aab9d5"/>
      <path d="M6 18h72" stroke="#d5dcea"/>
      <path d="M14 12h1m5 0h1m5 0h1" stroke="#7790be" strokeWidth="3" strokeLinecap="round"/>
      {[28,40,52].map((y,i) => <g key={y}>
        <circle cx="17" cy={y} r="3" fill={i ? '#d3dcef' : '#5369c6'}/>
        <rect x="25" y={y-2} width={i === 1 ? 23 : 32} height="4" rx="2" fill="#b7c4db"/>
      </g>)}
    </g>
    <g transform="rotate(5 82 45)">
      <rect x="51" y="19" width="66" height="52" rx="7" fill="#152442"/>
      <rect x="57" y="25" width="54" height="21" rx="4" fill="#5268ac"/>
      <path d="M63 33h18m-18 6h12" stroke="white" strokeWidth="2.6" strokeLinecap="round"/>
      <circle cx="100" cy="35.5" r="6" stroke="#9eb5de" strokeWidth="3"/>
      <path d="M100 29.5a6 6 0 0 1 0 12" stroke="#ffdebd" strokeWidth="3"/>
      {[57,76,95].map(x => <rect key={x} x={x} y="51" width="16" height="13" rx="2.5" fill="#374869"/>)}
    </g>
  </svg>;
}

export type ProjectRequest = {mode:'create'; parentPath:string; name:string} |
  {mode:'open' | 'edit' | 'empty'; path:string};
export type OpenMode = ProjectRequest['mode'];

export async function registerProject(request: ProjectRequest) {
  try {
    const signal = AbortSignal.timeout(15000);
    if (request.mode === 'create') {
      const {parentPath, name} = request;
      return await api<Project>('/projects/create', {parentPath, name}, signal);
    }
    return await api<Project>(request.mode === 'empty' ? '/projects/from-empty' : '/projects', {path:request.path}, signal);
  } catch (reason) {
    if (request.mode === 'create' && (reason instanceof TypeError || (reason instanceof Error && reason.name === 'TimeoutError'))) {
      throw new Error('未收到创建结果。请恢复连接后先查看项目列表和保存位置，确认文件夹是否已创建。');
    }
    if (reason instanceof Error && reason.name === 'TimeoutError') {
      throw new Error('连接超时，请先查看左侧项目列表，确认文件夹是否已添加。');
    }
    if ((request.mode === 'create' || request.mode === 'empty') && reason instanceof Error && 'status' in reason && reason.status === 404) {
      throw new Error('当前服务还不支持这种新建方式。请重启工作台后再试。');
    }
    throw reason;
  }
}
type ViewTask = (project: Project, id: string) => void;

type HomeView = {filter:HistoryFilter; limit:number; priority?:boolean};
const initialView:HomeView = {filter:'all',limit:homePageSize,priority:true};
const taskIcons = {running:'time',decision:'pick',attention:'attention',applied:'check',other:'tasks'} as const;
const emptyTasks:Record<HistoryFilter,string> = {
  all:'还没有任务。写好需求并创建任务后，就能从这里接着做。',
  running:'目前没有正在执行的任务。',
  decision:'目前没有等你决定的任务。',
  attention:'目前没有待处理的任务。',
  applied:'目前没有已采用的任务。',
  other:'目前没有其他任务。',
};
const created = new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});

export function HomeTaskList({tasks,failed,failedProjects,loading,retry,locations,onTask,view=initialView,onView}:ReturnType<typeof useHomeTasks> & {
  locations:Map<string,string>; onTask:ViewTask; view?:HomeView; onView?:(view:HomeView)=>void;
}) {
  const {filter,limit,priority=true} = view;
  const ordered = priority && filter === 'all' ? prioritizeTasks(tasks,item=>item.group) : tasks;
  const {counts,rows,remaining} = homeRows(ordered,filter,limit);
  const partial = failed > 0;
  const missing = failedProjects?.map(project=>{
    const parent = locations.get(project.id);
    return <bdi key={project.id} title={project.path}>{project.name}{parent && ' · ' + parent}</bdi>;
  });
  return <section className="home-tasks" aria-label="最近任务" aria-busy={loading}>
    <header>
      <div className="home-task-heading"><h3>最近任务</h3>
        {onView && filter === 'all' && tasks.length > 1 && <TaskOrder priority={priority}
          onChange={value=>onView({...view,priority:value})}/>}
      </div>
      {onView && <div className="home-filters" role="group" aria-label="按任务状态筛选">
        {historyFilters.map(([id,text]) => <button type="button" key={id} aria-pressed={filter === id} data-group={id}
          onClick={() => onView({filter:id,limit:homePageSize,priority})}>
          {text}<span>{loading ? '…' : partial && !counts[id] ? '—' : counts[id]}</span>
        </button>)}
      </div>}
    </header>
    {partial && !!missing?.length && <div className="home-read-warning" role="status">
      <div><strong>{failed} 个项目的任务没读全</strong>
        <span>{tasks.length ? '数量只统计已读取的任务。' : '暂时无法确定任务数量。'}</span>
      </div>
      {missing.length > 2 ? <details><summary>查看项目名单</summary>{missing}</details> : missing}
      <button type="button" onClick={retry}>重试</button>
    </div>}
    {rows.map(item => {
      const parent = locations.get(item.project.id);
      const {group} = item;
      return <button className="home-task" key={item.project.id + ':' + item.id} type="button" data-group={group}
        title={item.title + ' · ' + item.project.path} onClick={() => onTask(item.project,item.id)}>
        <span className="home-task-symbol"><Glyph name={taskIcons[group]}/></span>
        <span className="home-task-copy">
          <strong>{item.title}</strong>
          {item.nextStep && <span className="task-next-step">{item.nextStep}</span>}
        </span>
        <span className="home-parent"><Glyph name="folder"/><span>{item.project.name}{parent && ' · ' + parent}</span></span>
        <span className="home-status"><i className="dot"/>{item.status}</span>
        <time dateTime={item.createdAt}><span className="assistive">创建于</span>{created.format(new Date(item.createdAt))}</time>
        <Glyph name="next"/>
      </button>;
    })}
    {loading && <p className="home-note" role="status">{tasks.length ? '正在更新，暂时显示上次读到的任务…' : '正在读取任务…'}</p>}
    {partial && !missing?.length && <p className="home-note" role="status">{failed} 个项目的任务没能读到。<button type="button" onClick={retry}>重试</button></p>}
    {!loading && !failed && !rows.length && <p className="home-note" role="status">
      {emptyTasks[filter]}
      {filter !== 'all' && onView && <button type="button" onClick={() => onView({...initialView,priority})}>查看全部</button>}
    </p>}
    {onView && (remaining > 0 || rows.length > homePageSize) && <div className="home-more">
      <button type="button" onClick={() => onView({...view,limit:remaining ? limit + 9 : homePageSize})}>
        {remaining ? '再看 ' + Math.min(remaining,9) + ' 条' : '收起任务'}<Glyph name="down"/>
      </button>
    </div>}
  </section>;
}

export function ProjectStart({projects,onAdd,onDemo,onSelect,onFind,onEdit,onTask,onManage,removedCount}: {
  projects:Project[]; onAdd:(mode:OpenMode)=>void; onDemo:()=>void; onTask:ViewTask;
  onSelect:(project:Project)=>void; onFind:()=>void; onEdit:(project:Project)=>void;
  onManage?:(project?:Project)=>void; removedCount?:number;
}) {
  const recent = useHomeTasks(projects);
  const [view,setView] = useState(initialView);
  const locations = projectLocations(projects);
  return <section className="project-start" aria-labelledby="start-heading">
    <div className="home-hero">
      <HomeLandscape/>
      <h2 id="start-heading">今天想做什么？</h2>
      <p>打开已有项目继续改，或给新项目起个名字，选好保存位置。</p>
      <div className="home-actions">
        <button type="button" className="primary" onClick={() => onAdd('edit')}><Glyph name="folder"/>改已有项目</button>
        <button type="button" className="secondary" onClick={() => onAdd('create')}><Glyph name="plus"/>新建项目</button>
      </div>
    </div>
    {projects.length > 0 ? <>
      <HomeTaskList {...recent} view={view} onView={setView} locations={locations} onTask={onTask}/>
      <section className="home-projects" aria-label="本地项目">
        <header><h3>本地项目</h3>
          <div className="home-project-tools">
            {onManage && <button type="button" onClick={()=>onManage()}><Glyph name="layers"/>管理项目</button>}
            <button type="button" onClick={onFind}><Glyph name="search"/>查找全部项目</button>
          </div>
        </header>
        <div className="home-grid">
          {projects.slice(0,4).map(item => <div key={item.id} className="home-project" role="group" aria-label={item.name + ' · ' + item.path}>
            <button type="button" className="home-project-open" title={item.path} onClick={()=>onSelect(item)}
              aria-label={'打开项目 · ' + item.path}>
              <span className="home-folder"><Glyph name="folder"/></span>
              <span className="home-copy"><strong>{item.name}</strong><small dir="auto">{locations.get(item.id) || item.path}</small></span>
            </button>
            <div className="home-project-actions">
              <button type="button" title={'提问 · ' + item.path} onClick={() => onSelect(item)}><Glyph name="chat"/>提问</button>
              <button type="button" title={'修改 · ' + item.path} onClick={() => onEdit(item)}><Glyph name="new"/>修改</button>
              <button type="button" title={'查看任务 · ' + item.path} onClick={() => onTask(item,'list')}><Glyph name="tasks"/>任务</button>
              {onManage && <button type="button" title={'管理项目 · ' + item.path} aria-label={'管理项目 · ' + item.path}
                onClick={()=>onManage(item)}>管理</button>}
            </div>
          </div>)}
        </div>
      </section>
    </> : <p className="home-note">只想了解代码？<button type="button" onClick={() => onAdd('open')}>打开文件夹提问</button>
      {!!removedCount && onManage && <button type="button" onClick={()=>onManage()}>查看已移除的项目（{removedCount}）</button>}
    </p>}
    <button type="button" className="home-example" onClick={onDemo}>
      <SplitPreview/>
      <span><strong>看看两版网页有什么不同</strong><small>用内置清单试试勾选和筛选。无需登录，不调用模型。</small></span>
      <Glyph name="arrow"/>
    </button>
  </section>;
}

type PickerState = 'picking' | 'adding' | 'cancelled' | 'picked' | 'manual';

export function pickProjectFolder(signal: AbortSignal) {
  return api<{path:string | null}>('/projects/pick-folder', {confirmPick:true},
    AbortSignal.any([signal, AbortSignal.timeout(125_000)]));
}

export function FolderPickerButton({state, browse}: {state?: PickerState; browse: () => void}) {
  const picking = state === 'picking';
  return <button type="button" className="secondary" disabled={picking || state === 'adding'}
    aria-busy={picking} aria-describedby="picker-status" onClick={browse}>
    <Glyph name={picking ? 'time' : 'folder'}/>{picking ? '选择中…' : '选择文件夹'}
  </button>;
}

export function FolderPickerHelp({state, manual, creating}: {state?: PickerState; manual: () => void; creating?: boolean}) {
  return <p id="picker-status" className="open-project-help" role="status">
    {state === 'picking' ? <>正在等你在 Windows 窗口中选文件夹。<button type="button" onClick={manual}>改用手动输入</button></>
      : state === 'adding' ? creating ? '正在创建项目…' : '正在打开项目…'
      : state === 'cancelled' ? '这次没有选文件夹。可以重新选择，或粘贴完整路径。'
      : state === 'picked' ? creating ? '已选好保存位置。' : '已填入文件夹路径，确认无误后就可以继续。'
      : state === 'manual' ? '已停止选择。请把文件夹的完整路径粘贴到上方。'
      : creating ? '选择存放项目的文件夹，也可以粘贴完整路径。'
      : '也可以从文件资源管理器的地址栏复制完整路径，粘贴到上方。'}
  </p>;
}

export function ProjectConflict({message, path, disabled, retry, edit}: {
  message:string; path:string; disabled:boolean; retry:()=>void; edit:()=>void;
}) {
  return <>
    <p id="picker-status" role="alert" className="dialog-error">{message}<br/><bdi>{path}</bdi></p>
    <div className="dialog-actions">
      <button type="button" className="secondary" disabled={disabled} onClick={edit}>改为修改已有项目</button>
      <button type="button" className="primary" disabled={disabled} onClick={retry}>重新选择</button>
    </div>
  </>;
}

function validLocation(path: string) {
  // 手填支持 Windows 和 Unix 路径。目录存在性和系统差异由服务端核对。
  return isWindowsProjectPath(path) || /^\/(?!\/)/.test(path);
}

export function ProjectDestination({parentPath, name}: {parentPath:string; name:string}) {
  // 只预览，不把拼接后的路径用于创建。服务端会独立核对保存位置与名称。
  const separator = parentPath.startsWith('/') || !parentPath.includes('\\') ? '/' : '\\';
  const target = validLocation(parentPath) && !projectNameError(name) ? parentPath.replace(/[\\/]+$/, '') + separator + name : '';
  return <div className="project-destination" role="status">
    <Glyph name="folder"/>
    <span>{target ? <>将创建项目文件夹<bdi dir="ltr">{target}</bdi></>
      : '工作台会在所选位置新建一个与项目同名的文件夹。'}</span>
  </div>;
}

export function AddProjectDialog({onClose, onAdd, canPick, mode:initialMode = 'open', projects = [], onEdit}: {
  onClose: () => void; onAdd: (request: ProjectRequest) => Promise<void>; canPick: boolean;
  mode?: OpenMode; projects?: Project[]; onEdit?: (project: Project) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const adding = useRef(false);
  const [mode, setMode] = useState(initialMode);
  const creating = mode === 'create';
  const [name, setName] = useState('');
  const nameError = creating ? projectNameError(name) : undefined;
  // 保存位置和已有项目是不同的目录，切换时不能把父目录带到打开项目的入口。
  const [paths, setPaths] = useState<Partial<Record<OpenMode,string>>>({});
  const value = paths[mode] ?? '';
  function setValue(value: string) {
    setPaths(previous => ({...previous, [mode]: value}));
  }
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [state, setState] = useState<PickerState>();
  const busy = state === 'picking' || state === 'adding' ? state : undefined;
  const path = folderPath(value);
  const invalidPath = creating && !!path && !validLocation(path);
  const canSubmit = !!path && !busy && !nameError && !invalidPath;
  const known = mode === 'edit' && !!onEdit && projects.length > 0;
  const [filter, setFilter] = useState('');
  const needle = projects.length > 5 ? filter.trim().toLowerCase() : '';
  const matches = needle ? projects.filter(item =>
    item.name.toLowerCase().includes(needle) || item.path.toLowerCase().includes(needle)) : projects;
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    // 弹窗显示前 input 无法获得焦点，等 showModal 完成再定位到第一个输入框。
    node.querySelector('input')?.focus();
    return () => {pending.current?.abort(); node.close();};
  }, []);

  function close() {
    if (adding.current) return;
    pending.current?.abort();
    onClose();
  }

  function switchMode(next: OpenMode) {
    if (pending.current || adding.current || next === mode) return;
    setMode(next);
    setState(undefined);
    setConflict(false);
    setError('');
    requestAnimationFrame(() => (next === 'create' ? nameInput : input).current?.focus());
  }

  function enterManually() {
    pending.current?.abort();
    pending.current = null;
    setState('manual');
    requestAnimationFrame(() => input.current?.focus());
  }

  async function browse() {
    if (pending.current || adding.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState('picking');
    setError('');
    setConflict(false);
    try {
      const selected = await pickProjectFolder(controller.signal);
      if (controller.signal.aborted) return;
      if (selected.path) setValue(selected.path);
      setState(selected.path ? 'picked' : 'cancelled');
    } catch (reason) {
      if (controller.signal.aborted) return;
      setState(undefined);
      setError(reason instanceof Error && reason.name === 'TimeoutError' ? '选择超时，请再试一次或粘贴完整路径。'
        : reason instanceof Error ? reason.message : '打不开选择窗口，请粘贴路径。');
    } finally {
      if (pending.current === controller) pending.current = null;
      if (!controller.signal.aborted) {
        requestAnimationFrame(() => (creating && nameError ? nameInput : input).current?.focus());
      }
    }
  }
  function retry() {
    setValue('');
    setError('');
    setConflict(false);
    setState(undefined);
    if (canPick) void browse();
    else requestAnimationFrame(() => input.current?.focus());
  }
  async function add(intent: OpenMode) {
    if (pending.current || adding.current || !canSubmit) return;
    adding.current = true;
    setState('adding');
    setError('');
    setConflict(false);
    try {
      await onAdd(intent === 'create' ? {mode:intent, parentPath:path, name} : {mode:intent, path});
      onClose();
    } catch (reason) {
      adding.current = false;
      setState(undefined);
      const duplicate = reason instanceof Error && 'status' in reason && reason.status === 409;
      setConflict(intent === 'empty' && duplicate);
      setError(reason instanceof Error ? reason.message : '没有添加成功，请检查文件夹路径。');
      requestAnimationFrame(() => (creating && duplicate ? nameInput : input).current?.focus());
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // 提示冲突后，回车不能代替用户选择「改为修改已有项目」。
    if (conflict) return;
    const button = (event.nativeEvent as SubmitEvent).submitter;
    void add(mode === 'open' && button instanceof HTMLButtonElement && button.value === 'edit' ? 'edit' : mode);
  }
  return <dialog ref={dialog} className="open-project" onCancel={e => {e.preventDefault(); close();}} aria-labelledby="add-project-title">
    <div className="dialog-heading">
      <h2 id="add-project-title">{mode === 'open' ? '添加本地项目' : mode === 'edit' ? '改已有项目' : '新建项目'}</h2>
      <button type="button" className="plain-icon" disabled={busy === 'adding'} onClick={close} aria-label="关闭"><Glyph name="close"/></button>
    </div>
    {mode === 'open' ? <p>请选择整个项目文件夹。也可以
      <button type="button" className="new-project-link" disabled={!!busy} onClick={() => switchMode('create')}>新建项目</button>
    </p> : mode === 'edit' ? <p>{known ? '选一个项目，就能写下想改的地方。' : '请选择整个项目文件夹，下一步写下想改的地方。'}</p> : <>
      <div className="project-method" role="group" aria-label="新建方式">
        <button type="button" aria-pressed={creating} disabled={!!busy} onClick={() => switchMode('create')}>新建文件夹</button>
        <button type="button" aria-pressed={!creating} disabled={!!busy} onClick={() => switchMode('empty')}>使用已有空文件夹</button>
      </div>
      {!creating && <p>选一个已经建好的空文件夹，直接在里面开始新项目。</p>}
    </>}
    {known && <>
      {projects.length > 5 && <input className="known-search" type="search" aria-label="搜索已添加的项目"
        placeholder="搜索项目名或路径" value={filter} disabled={!!busy} onChange={e => setFilter(e.target.value)}/>}
      <div className="known-folders">
        {matches.map(item => <button type="button" key={item.id} disabled={!!busy}
          onClick={() => {onEdit(item); onClose();}}>
          <Glyph name="folder"/><span><strong>{item.name}</strong><small dir="auto">{item.path}</small></span>
          <Glyph name="arrow"/>
        </button>)}
        {!matches.length && <p role="status">没找到，可以在下方打开其他文件夹。</p>}
      </div>
    </>}
    <form onSubmit={submit}>
      {creating && <>
        <label htmlFor="project-name">项目名称</label>
        <div className="open-project-field">
          <input ref={nameInput} id="project-name" required placeholder="例如，阅读清单"
            disabled={!!busy} value={name} autoComplete="off" spellCheck={false}
            aria-invalid={!!name && !!nameError} aria-describedby={name && nameError ? 'project-name-error' : undefined}
            onChange={e => {setName(e.target.value); setError('');}}/>
        </div>
        {name && nameError && <p role="alert" id="project-name-error" className="dialog-error">{nameError}</p>}
      </>}
      <label htmlFor="project-path">{known ? '或打开其他文件夹' : creating ? '保存位置' : mode === 'empty' ? '新项目的空文件夹' : '项目文件夹'}</label>
      <div className="open-project-field">
        <input ref={input} id="project-path" required aria-invalid={invalidPath}
          aria-describedby={invalidPath ? 'project-path-error' : 'picker-status'}
          placeholder={creating ? '例如 D:\\项目' : '粘贴完整路径，例如 D:\\项目\\任务管理'}
          disabled={!!busy} value={value} maxLength={8192} autoComplete="off" spellCheck={false}
          onChange={e => {setValue(e.target.value); setError(''); setConflict(false); setState(undefined);}}/>
        {/* 原位按钮只负责打开，防止连点把尚未出现的窗口关闭。 */}
        {canPick && <FolderPickerButton state={state} browse={browse}/>}
      </div>
      {conflict ? <ProjectConflict message={error} path={path} disabled={!!busy} retry={retry} edit={() => void add('edit')}/> : <>
        <FolderPickerHelp state={state} manual={enterManually} creating={creating}/>
        {invalidPath && <p role="alert" id="project-path-error" className="dialog-error">请填写完整的保存位置，例如 D:\项目。</p>}
        {creating && <ProjectDestination parentPath={path} name={name}/>}
        {error && <p role="alert" className="dialog-error">{error}</p>}
        <div className="dialog-actions">
          {initialMode === 'open' && mode !== 'open'
            ? <button className="secondary" type="button" disabled={!!busy} onClick={() => switchMode('open')}>返回</button>
            : <button className="secondary" type="button" disabled={busy === 'adding'} onClick={close}>取消</button>}
          {mode === 'open' && <button className="primary" type="submit" disabled={!path || !!busy}>添加项目</button>}
          <button className={mode === 'open' ? 'secondary' : 'primary'} type="submit"
            value={mode === 'open' ? 'edit' : mode} disabled={!canSubmit}>
            {mode === 'open' ? '添加并修改' : creating ? busy === 'adding' ? '正在创建…' : '创建并写需求' : '去写需求'}
          </button>
        </div>
      </>}
      <p className="open-project-note">{creating ? '只创建空文件夹并添加到本机工作台，不会覆盖已有文件，也不会调用 AI。'
        : <>{mode === 'open' && '添加项目后可以提问，选「添加并修改」可以直接写需求。'}确认前不会改文件或使用模型额度。</>}</p>
    </form>
  </dialog>;
}
