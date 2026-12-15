import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, type Project, type Session, type Slot } from './api';
import { AddProjectDialog, Inspector, Timeline } from './panels';
import { useWorkspace } from './useWorkspace';
import { ProjectTasks, RecentTasks } from './tasks';
import { AgentContext, configuredModel } from './agents';
import { Navigation, SidePanel, WorkspaceBar } from './navigation';
import { Glyph } from './workspace-art';
import { QuickFind } from './quick-find';
import { ContinueInProject, needsProjectChoice, ProjectChoice, projectRequest, Shortcuts, Welcome } from './chat-start';
import { TaskMonitor } from './use-task-notices';
import { QueueContext, QueueDialog, QueueShortcut, useQueueWorkspace } from './queue-workspace';
import { NoticeInbox } from './notice-inbox';
import { NoticeBell, NoticeToast } from './notice-alert';
import type { TaskNotice } from './task-notices';
import './workspace.css';

type Selection = { projectId: string | null; sessionId: string | null };
const selectionKey = 'agent-workspace.selection';
function readSelection(): Selection {
  try {
    const value = JSON.parse(localStorage.getItem(selectionKey) || '{}');
    return { projectId: typeof value.projectId === 'string' ? value.projectId : null, sessionId: typeof value.sessionId === 'string' ? value.sessionId : null };
  } catch { return { projectId: null, sessionId: null }; }
}

function WorkspaceApp() {
  const queue = useQueueWorkspace();
  const {notices} = queue;
  const [selected, setSelected] = useState<Selection>(readSelection);
  const { workspace, setWorkspace, events, connection, error: networkError, refresh, refreshHistory } = useWorkspace(selected.sessionId);
  const [slot, setSlot] = useState<Slot>('A');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [choice, setChoice] = useState<{draftKey: string; prompt: string}>();
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 840px)').matches);
  const [floatingInspector, setFloatingInspector] = useState(() => window.matchMedia('(max-width: 1099px)').matches);
  const [collapsed, setCollapsed] = useState(false);
  const [finding, setFinding] = useState(false);
  const [inspection, setInspection] = useState(false);
  const [busy, setBusy] = useState(false);
  const [handover, setHandover] = useState<{projectId: string; visit: number; goal?: string; view?: string}>();
  const [showTasks, setShowTasks] = useState(() => {
    try { return sessionStorage.getItem('agent-workspace.view') === 'tasks'; } catch { return false; }
  });
  const actionLock = useRef(false);
  const restored = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const followEnd = useRef(true);
  const project = workspace?.projects.find(item => item.id === selected.projectId) || workspace?.projects[0];
  const sessions = (workspace?.sessions || []).filter(item => item.projectId === project?.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const session = sessions.find(item => item.id === selected.sessionId);
  const draftKey = session?.id || 'draft:' + project?.id + ':' + slot;
  const prompt = drafts[draftKey] || '';
  const request = projectRequest(prompt, project?.id, session, events);
  const activeSlot = session?.slot || slot;
  const running = session?.status === 'running';
  const agent = workspace?.agents.find(item => item.id === workspace.defaultAgentId);
  const agentName = agent?.name ?? '默认引擎';
  const canRead = !!agent?.installed && agent.capabilities.readOnly && agent.capabilities.cancellation;
  const canResume = !session?.nativeSessionId || !!agent?.capabilities.resume;
  const canSend = Boolean(project && canRead && canResume && prompt.trim() && !busy && !running);
  const choosing = canSend && !showTasks && choice?.draftKey === draftKey && choice.prompt === prompt;
  const error = actionError || networkError;

  useEffect(() => {
    if (choice && !choosing) setChoice(undefined);
  }, [choice, choosing]);
  useEffect(() => {
    try { sessionStorage.setItem('agent-workspace.view', showTasks ? 'tasks' : 'chat'); } catch { /* 存储不可用时保留当前页面状态。 */ }
  }, [showTasks]);
  useEffect(() => {
    try { localStorage.setItem(selectionKey, JSON.stringify(selected)); } catch { /* 部分浏览器禁用持久存储。 */ }
  }, [selected]);
  useEffect(() => {
    if (!workspace || !project || restored.current) return;
    restored.current = true;
    if (selected.projectId !== project.id || (selected.sessionId && !session)) {
      setSelected({ projectId: project.id, sessionId: session?.id || null });
    }
  }, [workspace, project, session, selected]);
  useEffect(() => { followEnd.current = true; }, [selected.sessionId]);
  useEffect(() => {
    const area = scroller.current;
    if (followEnd.current && area) area.scrollTop = area.scrollHeight;
  }, [events, selected.sessionId]);

  useEffect(() => {
    const size = window.matchMedia('(max-width: 840px)');
    const inspectorSize = window.matchMedia('(max-width: 1099px)');
    const update = () => { setCompact(size.matches); setNavOpen(false); };
    const updateInspector = () => setFloatingInspector(inspectorSize.matches);
    size.addEventListener('change', update);
    inspectorSize.addEventListener('change', updateInspector);
    return () => {
      size.removeEventListener('change', update);
      inspectorSize.removeEventListener('change', updateInspector);
    };
  }, []);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.isComposing || dialog || finding || document.querySelector('dialog:modal:not(.workspace-drawer)')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !event.shiftKey && !event.altKey && workspace && !busy) {
        event.preventDefault();
        setFinding(true);
      } else if (event.key === 'Escape' && inspection && !floatingInspector && !showTasks) {
        setInspection(false);
      }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [dialog, finding, workspace, busy, floatingInspector, inspection, showTasks]);

  function newDraft(target: Project | undefined, nextSlot: Slot = 'A') {
    if (!target || actionLock.current) return;
    setShowTasks(false);
    setSelected({ projectId: target.id, sessionId: null });
    setSlot(nextSlot);
    setNavOpen(false);
    if (floatingInspector) setInspection(false);
    setActionError('');
    requestAnimationFrame(() => input.current?.focus());
  }
  function chooseSession(item: Session) {
    if (actionLock.current) return;
    setShowTasks(false);
    setSelected({ projectId: item.projectId, sessionId: item.id });
    setNavOpen(false);
    if (floatingInspector) setInspection(false);
    setActionError('');
  }
  function openTasks(view = 'list', target = project, goal?: string) {
    if (!target || actionLock.current) return;
    if (target.id !== project?.id) setSelected({projectId: target.id, sessionId: null});
    // 即使已经在某个任务里，点侧栏入口也应回到列表。页面刷新仍恢复上次位置。
    setHandover(previous => ({
      projectId: target.id, visit: (previous?.visit ?? 0) + 1,
      view, goal: target.id === project?.id ? goal : undefined,
    }));
    setShowTasks(true);
    setNavOpen(false);
  }
  function editProject() {
    openTasks('new', project, request);
  }
  function viewNotice(item: TaskNotice) {
    if (item.kind === 'queue') { queue.control.show(); return; }
    const target = workspace?.projects.find(p => p.id === item.projectId);
    if (!target || actionLock.current) return;
    notices.dismiss();
    setActionError('');
    openTasks(item.taskId, target);
  }
  function openTaskSession(item: Session) {
    setWorkspace(current => current && { ...current, sessions: [...current.sessions.filter(old => old.id !== item.id), item] });
    chooseSession(item);
    void refresh();
  }
  async function addProject(path: string) {
    const added = await api<Project>('/projects', { path });
    setWorkspace(current => current && { ...current, projects: [...current.projects.filter(value => value.id !== added.id), added] });
    newDraft(added);
    void refresh();
  }
  function fillDraft(text: string) {
    setDrafts(current => ({ ...current, [draftKey]: text }));
    input.current?.focus();
  }
  function submitChat() {
    if (!canSend || choosing || actionLock.current) return;
    if (needsProjectChoice(prompt)) {
      setChoice({draftKey, prompt});
      return;
    }
    void send();
  }
  function reviseChat() {
    setChoice(undefined);
    input.current?.focus();
  }
  async function send() {
    if (!canSend || !project || actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setActionError('');
    let target = session;
    const text = prompt.trim();
    try {
      if (!target) {
        target = await api<Session>('/sessions', { projectId: project.id, slot: activeSlot, title: Array.from(text.split('\n')[0]).slice(0, 40).join('') });
        const created = target;
        setWorkspace(current => current && { ...current, sessions: [...current.sessions.filter(item => item.id !== created.id), created] });
        setSelected({ projectId: project.id, sessionId: created.id });
        setDrafts(current => ({ ...current, [created.id]: text, [draftKey]: '' }));
      }
      await api('/sessions/' + encodeURIComponent(target.id) + '/messages', { text });
      setDrafts(current => ({ ...current, [target!.id]: '' }));
      followEnd.current = true;
      await Promise.all([refresh(), refreshHistory()]);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : '消息发送失败');
      void refresh();
      void refreshHistory();
    } finally { actionLock.current = false; setBusy(false); }
  }
  async function cancel() {
    if (!session || !running || !agent?.capabilities.cancellation || actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setActionError('');
    try {
      await api('/sessions/' + encodeURIComponent(session.id) + '/cancel', {});
      await Promise.all([refresh(), refreshHistory()]);
    } catch (reason) { setActionError(reason instanceof Error ? reason.message : '取消失败'); }
    finally { actionLock.current = false; setBusy(false); }
  }

  const tasks = !!project && showTasks;
  const welcome = !session && !events.length;
  const navVisible = compact ? navOpen : !collapsed;
  const showInspector = !tasks && inspection;
  function header(title: ReactNode) {
    return <WorkspaceBar title={title} project={project} connection={connection} navVisible={navVisible}
      toggleNav={() => {
        if (compact) { setInspection(false); setNavOpen(value => !value); }
        else setCollapsed(value => !value);
      }}>
      <QueueShortcut compact/>
      <NoticeBell unread={notices.unread} onClick={notices.show}/>
      {tasks ? <button type="button" className="bar-button" onClick={() => setShowTasks(false)}>
        <Glyph name="chat"/>返回会话
      </button> : <>
        {!navVisible && <button type="button" className="bar-button" disabled={!project || busy} onClick={() => openTasks()}
          aria-label="协作任务" title="协作任务"><Glyph name="team"/><span>协作任务</span></button>}
        <button type="button" className="bar-button" aria-label="检查器" title="执行检查器" aria-expanded={inspection}
          onClick={() => setInspection(value => !value)}><Glyph name="panel"/><span>检查器</span></button>
      </>}
    </WorkspaceBar>;
  }
  const composer = <div className="composer-zone">
    {error && <div className="warning" role="alert"><span>{error}</span>{networkError && <button type="button"
      onClick={() => { void refresh(); void refreshHistory(); }}>重试</button>}</div>}
    {workspace && (!canRead || !canResume) && <p role="status" className="warning">
      {!canRead ? '暂时无法向 ' + agentName + ' 提问，请在「本机引擎」里检查安装状态和权限。' : '当前助手无法继续这段对话，请点「新建会话」。'}
    </p>}
    {!welcome && !choosing && <ContinueInProject disabled={!project || busy} editProject={editProject}
      hasDraft={!!prompt.trim()} hasRequest={!!request} fromWorkspace={!!session?.workspacePath}/>}
    <form className="composer" onSubmit={e => { e.preventDefault(); submitChat(); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (choosing && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          reviseChat();
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          if (!choosing && !e.repeat) e.currentTarget.requestSubmit();
        }
      }}>
      <textarea ref={input} aria-label={'发送给 ' + agentName + ' 的消息'} rows={welcome ? 3 : 2}
        value={prompt} disabled={busy || !canRead || !canResume} onChange={e => fillDraft(e.target.value)}
        placeholder={running ? '助手正在处理，可以先写下一条消息…' : !project ? '添加项目后就能向 AI 提问…' :
          welcome ? '比如，这个程序怎么启动？也可以写下想改的地方。' : '继续提问，或写下想改的地方…'}/>
      {choosing ? <ProjectChoice editProject={editProject} cancel={reviseChat} fromWorkspace={!!session?.workspacePath}
        discuss={() => { setChoice(undefined); void send(); }}/> : <div className="composer-footer">
        <div className="composer-controls">
          {session ? <span className="slot-control">{agentName} {activeSlot}</span> :
            <label className="slot-control" title="A 和 B 是两个单独的对话，默认用同一个模型。想让两位助手一起改程序，请点「修改项目」。">
              <select aria-label="选择独立会话" value={slot} disabled={busy || !canRead}
                onChange={e => setSlot(e.target.value as Slot)}>
                <option value="A">{agentName} A</option><option value="B">{agentName} B</option>
              </select><Glyph name="down"/>
            </label>}
          {agent && <span className="composer-model" title="当前会话的默认模型与推理档位">
            <Glyph name="layers"/><span>{configuredModel(agent)}</span>
          </span>}
          <span className="permission" title="聊天时 AI 可以看项目文件，但不会修改它们"><Glyph name="lock"/>只读</span>
        </div>
        {running ? <button type="button" className="stop" disabled={busy || !agent?.capabilities.cancellation}
          onClick={() => void cancel()}><span aria-hidden="true">■</span> 停止</button> :
          <button className="send-button" type="submit" disabled={!canSend} aria-label="发送消息" title="发送（Ctrl / ⌘ + Enter）">
            <Glyph name="send"/>
          </button>}
      </div>}
    </form>
    {welcome && !choosing && <Shortcuts disabled={!project || busy} fill={value => fillDraft(prompt ? prompt + '\n' + value : value)}
      hasDraft={!!prompt.trim()} editProject={editProject} openTasks={() => openTasks('list', project, prompt.trim() ? prompt : '')}/>}
    {prompt && !welcome && !choosing && <div className="send-hint">Ctrl + Enter 发送</div>}
  </div>;

  return <AgentContext.Provider value={workspace}><TaskMonitor.Provider value={notices.monitor}>
    <QueueContext.Provider value={queue.control}>
    <div className={'app-shell' + (navVisible ? '' : ' no-sidebar') + (showInspector ? ' with-inspector' : '')}>
      {navVisible && <SidePanel overlay={navOpen} side="left" label="项目导航" close={() => setNavOpen(false)}>
        <Navigation workspace={workspace} project={project} session={session} sessions={sessions}
          busy={busy} tasks={tasks} drawer={navOpen} close={() => setNavOpen(false)}
          create={() => newDraft(project, session?.slot === 'A' ? 'B' : 'A')} find={() => setFinding(true)}
          openTasks={() => openTasks()} add={() => setDialog(true)} select={newDraft} resume={chooseSession}/>
      </SidePanel>}
      {tasks ? <ProjectTasks key={project.id + ':' + (handover?.visit ?? 0)} project={project} onSession={openTaskSession} renderHeader={header}
        initialGoal={handover?.projectId === project.id ? handover.goal : undefined}
        initialView={handover?.projectId === project.id ? handover.view : undefined}/> :
        <main className={'conversation' + (welcome ? ' start-page' : '')}>
          {header(<h1 title={session?.title}>{session?.title || '新会话'}</h1>)}
          {welcome ? <div className="start-scroll"><div className="start-content">
            <Welcome needsProject={!!workspace && !project}/>{composer}
            {project && <RecentTasks key={project.id} projectId={project.id} disabled={busy}
              onSelect={id => openTasks(id)}/>}
          </div></div> : <>
            <div ref={scroller} className="conversation-scroll" onScroll={e => {
              const area = e.currentTarget;
              followEnd.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
            }}>
              {events.length ? <Timeline events={events} slot={activeSlot}/> :
                <p className="empty-history">发出第一条消息后，这里会显示对话和助手做过的操作。</p>}
            </div>
            {composer}
          </>}
        </main>}
      {showInspector && <SidePanel overlay={floatingInspector} side="right" label="执行检查器" close={() => setInspection(false)}>
        <Inspector project={project} session={session} slot={activeSlot} events={events} onClose={() => setInspection(false)}/>
      </SidePanel>}
    </div>
    {dialog && <AddProjectDialog onClose={() => setDialog(false)} onAdd={addProject}/>}
    {finding && workspace && <QuickFind workspace={workspace} onClose={() => setFinding(false)} onProject={newDraft} onSession={chooseSession}/>}
    {queue.open && <QueueDialog control={queue.control} projects={busy ? [] : workspace?.projects ?? []}
      close={queue.close} onView={item => {
        const target = workspace?.projects.find(p => p.id === item.projectId);
        if (!target || !item.taskId || actionLock.current) return;
        queue.close();
        openTasks(item.taskId, target);
      }}/>}
    {notices.toast && <NoticeToast item={notices.toast} disabled={busy || (notices.toast.kind !== 'queue' && !workspace?.projects.some(p => p.id === notices.toast?.projectId))}
      onView={viewNotice} onDismiss={notices.dismiss}/>}
    {notices.open && <NoticeInbox items={notices.items} projects={workspace?.projects ?? []} busy={busy}
      onView={viewNotice} onReadAll={() => notices.read()} onClose={notices.close}/>}
    </QueueContext.Provider>
  </TaskMonitor.Provider></AgentContext.Provider>;
}

createRoot(document.getElementById('root')!).render(<WorkspaceApp/>);
