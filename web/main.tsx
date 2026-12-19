import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, type Project, type Session, type Slot } from './api';
import { Inspector, Timeline } from './panels';
import { AddProjectDialog, currentProject, ProjectLocation, ProjectStart, registerProject, type OpenMode, type ProjectRequest } from './project-start';
import { ProjectManager } from './project-management';
import { useWorkspace } from './useWorkspace';
import { ExitButton, ExitDialog, ExitedWorkspace, collectExitText } from './workspace-exit';
import { CreateTask, PreviewDemo, ProjectTasks, RecentTasks } from './tasks';
import { AgentContext } from './agents';
import { automaticAssignments } from '../shared/automatic-plan';
import { ChatModels } from './chat-models';
import { chatModelState, chatModelsKey, readChatModelPreferences, saveChatModel, switchChat, type ChatLocation } from './chat-model-preferences';
import { Navigation, SidePanel, WorkspaceBar } from './navigation';
import { Glyph } from './workspace-art';
import { QuickFind } from './quick-find';
import { AutoHint, ChatModePicker, ContinueInProject, ProjectChoice, Shortcuts, Welcome } from './chat-start';
import { rememberDiscussionTask } from './discussion-task';
import { chatSource, composerAction, isTaskMode, linkedTask, messageBody, type ChatMode, type ChatSource, type ChatTaskLink } from './chat-task';
import { TaskMonitor } from './use-task-notices';
import { QueueContext, QueueDialog, QueueShortcut, useQueueWorkspace } from './queue-workspace';
import { NoticeInbox } from './notice-inbox';
import { NoticeBell, NoticeToast } from './notice-alert';
import type { TaskNotice } from './task-notices';
import './workspace.css';

type Selection = ChatLocation & { home?: boolean };
const selectionKey = 'agent-workspace.selection';
function readSelection(): Selection {
  try {
    const value = JSON.parse(localStorage.getItem(selectionKey) || '{}');
    if (value.home === true) return {projectId: null, sessionId: null, home: true};
    return { projectId: typeof value.projectId === 'string' ? value.projectId : null,
      sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
      slot: value.slot === 'B' ? 'B' : 'A', partnerId: typeof value.partnerId === 'string' ? value.partnerId : null };
  } catch { return { projectId: null, sessionId: null }; }
}

function WorkspaceRoot() {
  const [savedText, setSavedText] = useState<string[]>();
  // 退出后卸载工作台，停止连接重试、队列查询和任务轮询。
  return savedText ? <ExitedWorkspace texts={savedText}/> :
    <WorkspaceApp onExit={texts => setSavedText(previous => previous ?? texts)}/>;
}

function WorkspaceApp({onExit}: {onExit: (texts:string[]) => void}) {
  const queue = useQueueWorkspace();
  const {notices} = queue;
  const [selected, setSelected] = useState<Selection>(readSelection);
  const [models, setModels] = useState(readChatModelPreferences);
  const [chosenMode, setMode] = useState<ChatMode>('solo');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [confirmExit, setConfirmExit] = useState(false);
  function exited() {
    const fields = document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>(
      'textarea:not([readonly]), input:not([type]):not([readonly]), input[type="text"]:not([readonly])');
    onExit(collectExitText(drafts, fields));
  }
  const { workspace, setWorkspace, events, connection, error: networkError, refresh, refreshHistory } = useWorkspace(selected.sessionId, exited);
  const [sheet, setSheet] = useState<ChatSource>();
  const [links, setLinks] = useState<Record<string,ChatTaskLink | undefined>>({});
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState<OpenMode>();
  const [manager, setManager] = useState<{current?:Project}>();
  const [demo, setDemo] = useState(false);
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
  // 其他标签页从列表移除时，保留本页正在编辑的内容。刷新后只恢复仍在列表中的项目。
  const listed = selected.home ? undefined : currentProject(workspace,selected.projectId);
  const openId = useRef<string | undefined>(undefined);
  useEffect(()=>{ if (listed || selected.home) openId.current = listed?.id; },[listed,selected.home]);
  const project = listed ?? (!selected.home && selected.projectId && selected.projectId === openId.current
    ? workspace?.removedProjects?.find(item=>item.id === selected.projectId) : undefined);
  const sessions = (workspace?.sessions || []).filter(item => item.projectId === project?.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const session = sessions.find(item => item.id === selected.sessionId);
  const running = session?.status === 'running';
  // 正在讨论时从侧栏切回来，仍展示两位助手，不能把正在运行的一轮显示成单聊。
  const mode = running && events.at(-1)?.runId.startsWith('discussion:') ? 'discussion' : chosenMode;
  const activeSlot = session?.slot ?? selected.slot ?? 'A';
  const draftKey = session?.id || 'draft:' + project?.id + ':' + activeSlot;
  const prompt = drafts[draftKey] || '';
  const workMode = isTaskMode(mode) ? mode : undefined;
  const discussing = mode === 'discussion';
  const linkKey = workMode ? draftKey + ':' + workMode : draftKey;
  const source = chatSource(project, draftKey, prompt, session, events, workMode);
  const previousTask = linkedTask(source, links[linkKey]);
  const agent = workspace?.agents.find(item => item.id === workspace.defaultAgentId);
  const agentName = agent?.name ?? '默认引擎';
  const canRead = !!agent?.installed && agent.capabilities.readOnly && agent.capabilities.cancellation;
  const canResume = !session?.nativeSessionId || !!agent?.capabilities.resume;
  const recommendedB = workMode && workMode !== 'auto' && workspace
    ? automaticAssignments(workspace.agents, workspace.defaultAgentId, workMode)?.B : undefined;
  const chatSlots: Slot[] = discussing ? ['A', 'B'] : [activeSlot];
  const issues = agent && !workMode ? chatSlots.flatMap(slot => {
    const {problem} = chatModelState(agent, models[slot]);
    return problem ? ['助手 ' + slot + ' · ' + problem] : [];
  }) : [];
  const canSend = Boolean(!workMode && project && canRead && canResume && !issues.length &&
    (!discussing || (workspace?.canDiscuss && !session?.workspacePath)) &&
    (workspace?.canChooseChatModel || !chatSlots.some(slot => models[slot])) && prompt.trim() && !busy && !running);
  const action = composerAction(workMode && source ? source.text : prompt, !!previousTask, canSend, busy, running, mode);
  const choosing = mode === 'solo' && (action === 'prepare' || action === 'resume');
  const sameChat = sheet && !showTasks && sheet.projectId === project?.id && sheet.path === project.path && sheet.draftKey === draftKey;
  const error = actionError || networkError;

  useEffect(() => {
    if (sheet && !sameChat) setSheet(undefined);
  }, [sheet, sameChat]);
  useEffect(() => {
    try { sessionStorage.setItem('agent-workspace.view', showTasks ? 'tasks' : 'chat'); } catch { /* 存储不可用时保留当前页面状态。 */ }
  }, [showTasks]);
  useEffect(() => {
    try { localStorage.setItem(selectionKey, JSON.stringify(selected)); } catch { /* 部分浏览器禁用持久存储。 */ }
  }, [selected]);
  useEffect(() => {
    function syncModels(event: StorageEvent) {
      if (event.key === chatModelsKey || event.key === null) setModels(readChatModelPreferences());
    }
    window.addEventListener('storage', syncModels);
    return () => window.removeEventListener('storage', syncModels);
  }, []);
  useEffect(() => {
    if (!workspace || restored.current) return;
    restored.current = true;
    if (!project) {
      setShowTasks(false);
      if (selected.sessionId) setSelected({projectId: selected.projectId, sessionId: null});
      return;
    }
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

  function goHome() {
    if (actionLock.current) return;
    setMode('solo');
    setSelected({projectId: null, sessionId: null, home: true});
    setDemo(false);
    setShowTasks(false);
    setInspection(false);
    setNavOpen(false);
    setActionError('');
  }
  function manageProjects(current?:Project) {
    if (busy || !workspace) return;
    setManager({current});
  }
  function newDraft(target: Project | undefined, nextSlot: Slot = 'A') {
    if (!target || actionLock.current) return;
    setMode('solo');
    setDemo(false);
    setShowTasks(false);
    setSelected({ projectId: target.id, sessionId: null, slot: nextSlot });
    setNavOpen(false);
    if (floatingInspector) setInspection(false);
    setActionError('');
    requestAnimationFrame(() => input.current?.focus());
  }
  function selectAssistant(nextSlot: Slot) {
    if (!project || actionLock.current || sheet || session?.workspacePath || mode !== 'solo') return;
    setSelected(switchChat(selected, sessions, nextSlot));
    setActionError('');
    requestAnimationFrame(() => input.current?.focus());
  }
  function chooseSession(item: Session) {
    if (actionLock.current) return;
    setMode('solo');
    setDemo(false);
    setShowTasks(false);
    setSelected({ projectId: item.projectId, sessionId: item.id });
    setNavOpen(false);
    if (floatingInspector) setInspection(false);
    setActionError('');
  }
  function openTasks(view = 'list', target = project, goal?: string) {
    if (!target || actionLock.current) return;
    setDemo(false);
    if (target.id !== project?.id) {
      setMode('solo');
      setSelected({projectId: target.id, sessionId: null});
    }
    // 即使已经在某个任务里，点侧栏入口也应回到列表。页面刷新仍恢复上次位置。
    setHandover(previous => ({
      projectId: target.id, visit: (previous?.visit ?? 0) + 1,
      view, goal: target.id === project?.id ? goal : undefined,
    }));
    setShowTasks(true);
    setNavOpen(false);
  }
  function editProject() {
    if (!project || actionLock.current || sheet) return;
    if (showTasks || (!source && !workMode)) openTasks('new', project);
    else if (previousTask) openTasks(previousTask, project);
    else {
      setNavOpen(false);
      setSheet(source ?? {projectId: project.id, path: project.path, draftKey, text: '',
        fromWorkspace: !!session?.workspacePath, mode: workMode});
    }
  }
  function closeSheet() {
    setSheet(undefined);
    requestAnimationFrame(() => input.current?.focus());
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
  async function addProject(request: ProjectRequest) {
    const added = await registerProject(request);
    setWorkspace(current => current && { ...current, projects: [...current.projects.filter(value => value.id !== added.id), added] });
    if (request.mode !== 'open') openTasks('new', added);
    else newDraft(added);
    void refresh();
  }
  function fillDraft(text: string) {
    if (links[linkKey] && text !== prompt) setLinks(current => ({...current, [linkKey]: undefined}));
    setDrafts(current => ({ ...current, [draftKey]: text }));
    input.current?.focus();
  }
  function submitChat() {
    if (actionLock.current || sheet) return;
    if (action === 'prepare' || action === 'resume') editProject();
    else if (action === 'send') void send();
  }
  async function send() {
    if (!canSend || !project || !agent || actionLock.current || sheet) return;
    const text = prompt.trim();
    const body = messageBody(mode, text, activeSlot, models, agent.id);
    if (!body) return;
    actionLock.current = true;
    setBusy(true);
    setActionError('');
    let target = session;
    try {
      if (!target) {
        target = await api<Session>('/sessions', { projectId: project.id, slot: activeSlot, title: Array.from(text.split('\n')[0]).slice(0, 40).join('') });
        const created = target;
        setWorkspace(current => current && { ...current, sessions: [...current.sessions.filter(item => item.id !== created.id), created] });
        setSelected({ projectId: project.id, sessionId: created.id, slot: activeSlot, partnerId: selected.partnerId });
        setDrafts(current => ({ ...current, [created.id]: text, [draftKey]: '' }));
      }
      await api('/sessions/' + encodeURIComponent(target.id) + '/messages', body);
      setLinks(current => ({...current, [linkKey]: undefined}));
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
  const showInspector = !!project && !tasks && inspection;
  function header(title: ReactNode) {
    return <WorkspaceBar title={title} project={project} connection={connection} navVisible={navVisible}
      toggleNav={() => {
        if (compact) { setInspection(false); setNavOpen(value => !value); }
        else setCollapsed(value => !value);
      }}>
      <QueueShortcut compact/>
      <NoticeBell unread={notices.unread} onClick={notices.show}/>
      {demo && !project ? <button type="button" className="bar-button" onClick={() => setDemo(false)}>
        <Glyph name="folder"/>返回首页
      </button> : tasks ? <button type="button" className="bar-button" onClick={() => setShowTasks(false)}>
        <Glyph name="chat"/>返回会话
      </button> : project && <>
        {!navVisible && <button type="button" className="bar-button" disabled={!project || busy} onClick={() => openTasks()}
          aria-label="协作任务" title="协作任务"><Glyph name="team"/><span>协作任务</span></button>}
        <button type="button" className="bar-button" aria-label="检查器" title="执行检查器" aria-expanded={inspection}
          onClick={() => setInspection(value => !value)}><Glyph name="panel"/><span>检查器</span></button>
      </>}
      <ExitButton available={workspace?.canExitWorkspace} disabled={busy || connection !== 'online'}
        open={() => setConfirmExit(true)}/>
    </WorkspaceBar>;
  }
  const composer = <div className="composer-zone">
    {error && <div className="warning" role="alert"><span>{error}</span>{networkError && <button type="button"
      onClick={() => { void refresh(); void refreshHistory(); }}>重试</button>}</div>}
    {!workMode && workspace && (!canRead || !canResume) && <p role="status" className="warning">
      {!canRead ? '暂时无法向 ' + agentName + ' 提问，请检查助手的安装和权限。' : '当前助手无法继续这段对话，请点「新建会话」。'}
      你仍然可以写需求，点「修改项目」准备任务。
    </p>}
    {workspace && canRead && connection === 'online' && mode === 'solo' && !workspace.canChooseChatModel && <p className="warning" role="status">
      后台暂不支持切换聊天模型，请更新工作台后再试。
    </p>}
    {discussing && !workspace?.canDiscuss && <p className="warning" role="status">
      {connection !== 'online' ? '正在连接工作台，请稍等。' : '当前后台还不支持双人讨论，请更新工作台。'}
    </p>}
    {workspace?.canChooseChatModel && canRead && issues.map(problem => <p className="warning" role="alert" key={problem}>{problem}</p>)}
    {!welcome && !choosing && mode === 'solo' && <ContinueInProject disabled={!project || busy} editProject={editProject}
      hasDraft={!!prompt.trim()} hasRequest={!!source} linked={!!previousTask} fromWorkspace={!!session?.workspacePath}/>}
    <form className="composer" onSubmit={e => { e.preventDefault(); submitChat(); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.target !== input.current) return;
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          if (!e.repeat) e.currentTarget.requestSubmit();
        }
      }}>
      <ChatModePicker mode={mode} disabled={busy || running || !project} inCopy={!!session?.workspacePath} owner={session?.slot}
        select={next => {setMode(next); setActionError(''); input.current?.focus();}}/>
      <textarea ref={input} aria-label="输入问题或修改需求" rows={welcome ? 3 : 2}
        value={prompt} disabled={busy || !project} onChange={e => fillDraft(e.target.value)}
        placeholder={running ? '助手正在处理，可以先写下一条消息…' :
          discussing ? '想让 A 和 B 讨论什么？比如，筛选放在列表上方还是侧边更好？' :
          mode === 'auto' ? '比如，给任务列表加状态筛选，保留原来的添加和删除功能。' :
          mode === 'pair' ? '描述需要修改的地方，以及 B 应该重点检查什么…' :
          mode === 'compare' ? '写下同一份需求，A 和 B 会分别做一版…' :
          welcome ? '比如，这个程序怎么启动？也可以写下想改的地方。' : '继续提问，或写下想改的地方…'}/>
      <div className="composer-footer">
        {mode === 'auto' ? <AutoHint goal={prompt} linked={!!previousTask} canStartSolo={!!workspace?.canStartSolo}/> :
          agent && <ChatModels mode={mode} recommendedB={recommendedB} agent={agent} choices={models} active={activeSlot} select={selectAssistant}
          busy={busy || !workspace?.canChooseChatModel} running={running} inCopy={!!session?.workspacePath}
          update={(target, value) => {setModels(saveChatModel(target, value)); setActionError('');}}/>}
        <div className="composer-actions">
          <span className="permission"><Glyph name="lock"/>{workMode ? '确认后改副本' : session?.workspacePath ? '只读副本' : '只读'}</span>
          {choosing ? <span className="chat-target">只问 {activeSlot}</span> : running ?
            <button type="button" className="stop" disabled={busy || !agent?.capabilities.cancellation}
              onClick={() => void cancel()}><span aria-hidden="true">■</span> 停止</button> :
            <button className="send-button" type="submit" disabled={action === 'none'} title="Ctrl / ⌘ + Enter">
              {workMode ? previousTask ? '回到刚建的任务' : mode === 'auto' ? '查看安排' : source?.messageId ? '核对上条需求' : '核对需求'
                : discussing ? '开始讨论' : '发给 ' + activeSlot}<Glyph name={workMode ? 'next' : 'send'}/>
            </button>}
        </div>
      </div>
      {choosing && project && <ProjectChoice editProject={editProject} fromWorkspace={!!session?.workspacePath}
        canDiscuss={canSend} linked={!!previousTask} name={project.name} discuss={() => void send()}/>}
    </form>
    {welcome && mode === 'solo' && <Shortcuts disabled={!project || busy} fill={value => fillDraft(prompt ? prompt + '\n' + value : value)}
      hasDraft={!!prompt.trim()} editProject={choosing ? undefined : editProject} openTasks={() => openTasks('web-draft', project, prompt.trim() ? prompt : '')}/>}
    {prompt && !welcome && action !== 'none' && <div className="send-hint">Ctrl + Enter {action === 'resume' ? '回到任务'
      : mode === 'auto' ? '查看安排' : action === 'prepare' ? '核对需求' : discussing ? '开始讨论' : '发送'}</div>}
  </div>;

  return <AgentContext.Provider value={workspace}><TaskMonitor.Provider value={notices.monitor}>
    <QueueContext.Provider value={queue.control}>
    <div className={'app-shell' + (navVisible ? '' : ' no-sidebar') + (showInspector ? ' with-inspector' : '')}>
      {navVisible && <SidePanel overlay={navOpen} side="left" label="项目导航" close={() => setNavOpen(false)}>
        <Navigation workspace={workspace} project={project} session={session} sessions={sessions}
          busy={busy} tasks={tasks} drawer={navOpen} home={goHome} close={() => setNavOpen(false)}
          create={() => newDraft(project, session?.slot === 'A' ? 'B' : 'A')} find={() => setFinding(true)}
          demo={demo} edit={editProject}
          openTasks={item => openTasks('list', item)} add={() => setDialog('open')}
          manage={workspace?.removedProjects && (workspace.projects.length || workspace.removedProjects.length)
            ? ()=>manageProjects(project) : undefined}
          select={newDraft} resume={chooseSession}/>
      </SidePanel>}
      {!project ? <main className={'conversation ' + (demo ? 'task-page' : 'start-page')}>
        {header(<h1>{demo ? '试用示例' : '工作台首页'}</h1>)}
        {demo ? <div className="task-scroll"><div className="task-content"><PreviewDemo/></div></div> :
          <div className="start-scroll"><div className="start-content home-content">
            {networkError && <div className="warning" role="alert">{networkError}<button type="button" onClick={() => void refresh()}>重试</button></div>}
            {workspace ? <ProjectStart projects={workspace.projects} onAdd={setDialog}
              onManage={workspace.removedProjects ? manageProjects : undefined} removedCount={workspace.removedProjects?.length}
              onEdit={item => openTasks('new', item)} onTask={(item,id) => openTasks(id, item)}
              onDemo={() => setDemo(true)} onSelect={newDraft} onFind={() => setFinding(true)}/> :
              !networkError && <p role="status">正在打开本地工作台…</p>}
          </div></div>}
      </main> : tasks ? <ProjectTasks key={project.id + ':' + (handover?.visit ?? 0)} project={project} onSession={openTaskSession} renderHeader={header}
        initialGoal={handover?.projectId === project.id ? handover.goal : undefined}
        initialView={handover?.projectId === project.id ? handover.view : undefined}/> :
        <main className={'conversation' + (welcome ? ' start-page' : '')}>
          {header(<h1 title={session?.title}>{session?.title || '新会话'}</h1>)}
          {welcome ? <div className="start-scroll"><div className="start-content">
            <Welcome mode={mode}/>
            <ProjectLocation project={project} onAdd={() => setDialog('open')} disabled={busy}/>
            {composer}
            {project && <RecentTasks key={project.id} projectId={project.id} disabled={busy}
              onSelect={id => openTasks(id)}/>}
          </div></div> : <>
            <div ref={scroller} className="conversation-scroll" onScroll={e => {
              const area = e.currentTarget;
              followEnd.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
            }}>
              {events.length ? <Timeline events={events} slot={activeSlot} running={running}
                discussion={session ? {project, session, disabled:busy || running || !!sheet,
                  prepare: next => {
                    if (actionLock.current || sheet || running || next.draftKey !== draftKey) return;
                    setNavOpen(false);
                    setSheet(next);
                  },
                  open: id => openTasks(id, project),
                } : undefined}/> :
                <p className="empty-history">发出第一条消息后，这里会显示对话和助手做过的操作。</p>}
            </div>
            {composer}
          </>}
        </main>}
      {showInspector && <SidePanel overlay={floatingInspector} side="right" label="执行检查器" close={() => setInspection(false)}>
        <Inspector project={project} session={session} slot={activeSlot} events={events} onClose={() => setInspection(false)}/>
      </SidePanel>}
    </div>
    {sameChat && project && sheet && <CreateTask key={sheet.discussion?.runId ?? draftKey} project={project}
      chat={{source:sheet, close:closeSheet, mode:sheet.mode}}
      onCreated={(id, usedMessage, destination) => {
        if (sheet.discussion) rememberDiscussionTask(sheet, id);
        else if (usedMessage) setLinks(current => ({...current, [linkKey]: {source:sheet, taskId:id}}));
        if (destination === 'chat') {
          // 只清掉已经建好任务的输入。历史消息、讨论和后来输入的文字保留。
          if (usedMessage && sheet.messageId === undefined && !sheet.discussion) {
            setDrafts(current => current[draftKey] === sheet.text ? {...current, [draftKey]:''} : current);
          }
          closeSheet();
          return;
        }
        setSheet(undefined);
        openTasks(id, project);
      }}/>}
    {confirmExit && <ExitDialog close={() => setConfirmExit(false)} exited={exited}/>}
    {manager && workspace && <ProjectManager workspace={workspace} current={manager.current} queue={queue.control.state.items}
      onTask={(item,id)=>openTasks(id,item)}
      close={()=>setManager(undefined)} refresh={refresh} onRemoved={id=>{ if (id === project?.id) goHome(); }}/>}
    {dialog && <AddProjectDialog mode={dialog} projects={workspace?.projects} canPick={!!workspace?.canPickFolder}
      onEdit={item => openTasks('new', item)} onClose={() => setDialog(undefined)} onAdd={addProject}/>}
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

createRoot(document.getElementById('root')!).render(<WorkspaceRoot/>);
