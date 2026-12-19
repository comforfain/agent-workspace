import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { Project, Session, Workspace } from './api';
import { RuntimeLine } from './panels';
import { BrandMark, Glyph } from './workspace-art';
import { projectLocations } from './project-locations';

// 窄屏时交给原生模态框隔离背景焦点，关闭后焦点回到触发按钮。
export function SidePanel({overlay, side, label, close, children}: {
  overlay: boolean; side: 'left' | 'right'; label: string; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    panel.showModal();
    return () => panel.close();
  }, [overlay]);

  if (!overlay) return children;
  return <dialog className="workspace-drawer" data-side={side} ref={ref} aria-label={label}
    onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    {children}
  </dialog>;
}

type NavigationProps = {
  workspace: Workspace | null;
  project?: Project;
  session?: Session;
  sessions: Session[];
  busy: boolean;
  tasks: boolean;
  drawer: boolean;
  close: () => void;
  home: () => void;
  demo?: boolean;
  edit: () => void;
  create: () => void;
  find: () => void;
  openTasks: (project?:Project) => void;
  add: () => void;
  manage?: () => void;
  select: (project: Project) => void;
  resume: (session: Session) => void;
};

export function Navigation({workspace, project, sessions, session, busy, tasks, drawer, close, home, demo, edit, create,
  find, openTasks, add, manage, select, resume}: NavigationProps) {
  const locations = useMemo(() => projectLocations(workspace?.projects ?? []), [workspace?.projects]);
  return <aside className="sidebar" id="project-navigation" aria-label="项目导航">
    <div className="brand">
      <button type="button" className="brand-home" title="返回首页" aria-label="Agent Workspace，返回首页"
        disabled={busy} onClick={home}><BrandMark/><strong>Agent Workspace</strong></button>
      {drawer && <button type="button" className="plain-icon drawer-close" onClick={close} aria-label="收起项目导航"><Glyph name="close"/></button>}
    </div>
    <div className="nav-body">
      <nav className="nav-primary" aria-label="工作台">
        <button className="primary" type="button" disabled={!workspace || busy} onClick={project ? edit : add}>
          <Glyph name={project ? 'new' : 'folder'}/>{project ? '修改项目' : '打开项目'}
        </button>
        <button type="button" disabled={busy} aria-current={!project && !demo ? 'page' : undefined} onClick={home}>
          <Glyph name="home"/>工作台首页
        </button>
        {project && <button type="button" disabled={busy} onClick={create}><Glyph name="chat"/>新建会话</button>}
        {project && <button type="button" disabled={busy} aria-current={tasks ? 'page' : undefined} onClick={() => openTasks(project)}>
          <Glyph name="team"/>协作任务
        </button>}
        {!!workspace?.projects.length && <button type="button" disabled={busy} aria-keyshortcuts="Control+k Meta+k" onClick={find}>
          <Glyph name="search"/>快速查找<kbd>Ctrl K</kbd>
        </button>}
      </nav>
      <div className="nav-section-label"><h2>本地项目</h2>
        {manage && <button type="button" className="nav-manage" disabled={busy} aria-label="管理本地项目" onClick={manage}>管理</button>}
        <button type="button" className="plain-icon" aria-label="添加本地项目" title="添加本地项目" disabled={busy} onClick={add}><Glyph name="plus"/></button>
      </div>
      <nav className="project-list" aria-label="本地项目">{workspace?.projects.map(item =>
        <div className="nav-project" key={item.id}>
        <button type="button" title={item.path} aria-current={item.id === project?.id ? 'true' : undefined}
          disabled={busy} onClick={() => select(item)}>
          <Glyph name="folder"/><span>{item.name}
            {locations.has(item.id) && <small dir="auto">{locations.get(item.id)}</small>}
          </span>
        </button>
        <button type="button" className="nav-project-tasks" title={'查看任务 · ' + item.path}
          aria-label={'查看任务 · ' + item.name + ' · ' + (locations.get(item.id) || item.path)}
          disabled={busy} onClick={() => openTasks(item)}><Glyph name="tasks"/></button>
        </div>)}
        {workspace && !workspace.projects.length && <p className="nav-empty">
          {workspace.removedProjects?.length ? '在「管理」中可以恢复已移除的项目' : '打开过的项目会显示在这里'}
        </p>}</nav>
      {project && <><div className="nav-section-label"><h2>项目会话</h2><span>{sessions.length}</span></div>
      <nav className="session-list" aria-label="项目会话">{sessions.map(item =>
        <button type="button" title={item.title} key={item.id} aria-current={!tasks && session?.id === item.id ? 'page' : undefined}
          disabled={busy} onClick={() => resume(item)}>
          <Glyph name="chat"/><span>{item.title || '未命名会话'}</span>
          {item.status === 'running' && <i className="dot" aria-label="执行中"/>}
          <small>{item.slot}</small>
        </button>)}
        {workspace && !sessions.length && <p className="nav-empty">还没有会话</p>}</nav></>}
    </div>
    <div className="runtime-box"><h2>本机引擎</h2>
      {workspace?.agents.map(item => <RuntimeLine key={item.id} runtime={item}/>)}
    </div>
  </aside>;
}

type BarProps = {
  project?: Project;
  connection: 'online' | 'offline' | 'connecting';
  navVisible: boolean;
  toggleNav: () => void;
  title: ReactNode;
  children: ReactNode;
};

export function WorkspaceBar({project, connection, navVisible, toggleNav, title, children}: BarProps) {
  const label = navVisible ? '收起项目导航' : '显示项目导航';
  const status = connection === 'online' ? '本地服务已连接' : connection === 'offline' ? '实时连接重试中' : '正在连接本地服务';
  return <header className="workspace-bar">
    <button className="plain-icon" type="button" aria-label={label} title={label}
      aria-controls="project-navigation" aria-expanded={navVisible} onClick={toggleNav}><Glyph name="sidebar"/></button>
    <div className="breadcrumb">
      {project && <><span className="current-project" title={project.path}><Glyph name="folder"/><span>{project.name}</span></span>
        <span className="crumb-slash" aria-hidden="true">/</span></>}
      {title}
    </div>
    <div className="bar-actions">
      <span className={'connection ' + connection} role="status" title={status}>
        <i className="dot"/><span>{status}</span>
      </span>
      {children}
    </div>
  </header>;
}
