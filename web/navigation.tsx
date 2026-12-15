import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { Project, Session, Workspace } from './api';
import { RuntimeLine } from './panels';
import { BrandMark, Glyph } from './workspace-art';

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
  create: () => void;
  find: () => void;
  openTasks: () => void;
  add: () => void;
  select: (project: Project) => void;
  resume: (session: Session) => void;
};

export function Navigation({workspace, project, sessions, session, busy, tasks, drawer, close, create,
  find, openTasks, add, select, resume}: NavigationProps) {
  return <aside className="sidebar" id="project-navigation" aria-label="项目导航">
    <div className="brand"><BrandMark/><strong>Agent Workspace</strong>
      {drawer && <button type="button" className="plain-icon drawer-close" onClick={close} aria-label="收起项目导航"><Glyph name="close"/></button>}
    </div>
    <div className="nav-body">
      <nav className="nav-primary" aria-label="工作台">
        <button className="new-session primary" type="button" disabled={!project || busy} onClick={create}>
          <Glyph name="new"/>新建会话
        </button>
        <button type="button" disabled={!project || busy} aria-current={tasks ? 'page' : undefined} onClick={openTasks}>
          <Glyph name="team"/>协作任务
        </button>
        <button type="button" disabled={!workspace || busy} aria-keyshortcuts="Control+k Meta+k" onClick={find}>
          <Glyph name="search"/>快速查找<kbd>Ctrl K</kbd>
        </button>
      </nav>
      <div className="nav-section-label"><h2>本地项目</h2>
        <button type="button" className="plain-icon" aria-label="添加本地项目" title="添加本地项目" disabled={busy} onClick={add}><Glyph name="plus"/></button>
      </div>
      <nav className="project-list" aria-label="本地项目">{workspace?.projects.map(item =>
        <button type="button" title={item.path} key={item.id} aria-current={item.id === project?.id ? 'true' : undefined}
          disabled={busy} onClick={() => select(item)}>
          <Glyph name="folder"/><span>{item.name}</span>{item.id === project?.id && <Glyph name="check"/>}
        </button>)}</nav>
      <div className="nav-section-label"><h2>项目会话</h2><span>{sessions.length}</span></div>
      <nav className="session-list" aria-label="项目会话">{sessions.map(item =>
        <button type="button" title={item.title} key={item.id} aria-current={!tasks && session?.id === item.id ? 'page' : undefined}
          disabled={busy} onClick={() => resume(item)}>
          <Glyph name="chat"/><span>{item.title || '未命名会话'}</span>
          {item.status === 'running' && <i className="dot" aria-label="执行中"/>}
          <small>{item.slot}</small>
        </button>)}
        {workspace && !sessions.length && <p className="nav-empty">还没有会话</p>}</nav>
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
