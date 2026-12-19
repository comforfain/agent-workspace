import { useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import type { Project, Session } from './api';
import { AgentContext } from './agents';
import { launchManual, type LaunchStep } from './manual-launch';
import { lookupRequest, manualStartModels, pendingRequest, releaseRequest, reserveRequest, type ManualModels, type ManualRequest } from './manual-request';
import { ManualReview } from './manual-review';
import { AutomaticStart } from './automatic-start';
import { historyActive, historyNextStep, taskStatus, type HistoryItem } from './task-history';
import { listedTasks } from './listed-tasks';
import { TaskOrder } from './task-order';
import { MethodChoice, rememberChatMode, readTaskSetup, taskMethod } from './task-flow';
import { useProjectReady } from './project-ready';
import { ProjectProfileCard } from './project-profile';
import { manualLimits, manualTask, previewOptions } from './manual-task';
import { sourceKey, type ChatTaskMode } from './chat-task';
import { goalChecks } from './goal-checks';
import { ChatTaskSheet, type ChatTask } from './chat-task-sheet';
import { DiscussionPicks } from './discussion-picks';
import './manual-task.css';
import { Glyph, TaskCover } from './workspace-art';
import { ProjectLocation } from './project-start';
import { competitionSample, taskName } from './task-notices';
import { TaskMonitor, useListedTasks } from './use-task-notices';
import { dateFormat, useDraft, useTaskResource, useTaskAction, useTaskPolling, useTaskInfo } from './task-hooks';
import { deferredPanel } from './deferred-panel';
import './tasks.css';
import { historyFilters, historyGroup, selectHistory, type HistoryFilter } from './project-history';
import './project-history.css';

export const PreviewDemo = deferredPanel('示例预览', () => import('./preview').then(module => module.PreviewDemo));
const TaskDetails = deferredPanel('任务详情', () => import('./task-detail').then(module => module.TaskDetail));

function TaskMark({kind}: {kind: 'window' | 'back' | 'next' | 'history' | 'demo'}) {
  const paths = {
    window: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM3 9h18M8.5 9v11M6 6.5h.5m2.5 0h.5',
    back: 'M19 12H5m6-6-6 6 6 6', next: 'm9 6 6 6-6 6',
    demo: 'M13 5h6v6M19 5 8 16M16 13v6H5V8h6',
    history: 'M3 5v5h5M3.5 10a8.5 8.5 0 1 1 .9 6M12 7v5l3 2',
  };
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[kind]}/></svg>;
}

type RecentProps = {onSelect: (id: string) => void; disabled: boolean};

export function RecentCards({tasks, onSelect, disabled}: RecentProps & {tasks: HistoryItem[]}) {
  const top = [...tasks.filter(historyActive), ...tasks.filter(task => !historyActive(task))].slice(0, 3);
  return <section className="recent-work" aria-label="最近协作">
    <header><h2>最近协作</h2>
      <button type="button" disabled={disabled} onClick={() => onSelect('list')}>全部任务<Glyph name="arrow"/></button>
    </header>
    {top.length ? <div className="recent-cards">{top.map((task, i) =>
      <button type="button" key={task.id} disabled={disabled} className="recent-card" onClick={() => onSelect(task.id)}>
        <TaskCover index={i}/>
        <strong title={taskName(task)}>{taskName(task)}</strong>
        <span data-state={historyGroup(task)}>{taskStatus(task)}</span>
        <time dateTime={task.createdAt}>{dateFormat.format(new Date(task.createdAt))}</time>
      </button>)}</div> :
      <button type="button" className="recent-demo" disabled={disabled} onClick={() => onSelect('preview-demo')}>
        <TaskCover index={0}/><strong>看看两版网页有什么不同</strong>
        <span>打开内置示例，不调用模型</span><Glyph name="arrow"/>
      </button>}
  </section>;
}

function useProjectList(projectId:string) {
  const {data, error, refresh} = useTaskResource<{tasks: unknown}>('/projects/' + encodeURIComponent(projectId) + '/tasks');
  const list = useMemo(()=>data && listedTasks(data.tasks,projectId),[data,projectId]);
  useListedTasks(list?.tasks);
  useTaskPolling(!!list?.tasks.some(historyActive), refresh, 4000);
  return {list,error,refresh};
}

function PartialList({refresh}:{refresh:()=>void}) {
  return <p className="warning list-incomplete" role="status">有些任务暂时无法核对，只显示已确认的记录。
    <button type="button" onClick={refresh}>重试</button></p>;
}

export function RecentTasks({projectId, ...props}: RecentProps & {projectId: string}) {
  const {list,error,refresh} = useProjectList(projectId);
  // 读取失败时不可把历史误报为空，问答和新建入口仍可使用。
  if (error) return <p className="warning" role="alert">暂时无法读取最近协作<button type="button" onClick={refresh}>重试</button></p>;
  return list && <>
    {list.incomplete && <PartialList refresh={refresh}/>}
    {(!list.incomplete || list.tasks.length > 0) && <RecentCards tasks={list.tasks} {...props}/>}
  </>;
}

type ListPosition = {taskId:string; filter:HistoryFilter; query:string; expanded:boolean; priority?:boolean};
type ListNavigation = {restore?:ListPosition; onSelect:(id:string, position?:ListPosition) => void};

export function ProjectHistory({tasks, onSelect, restore, incomplete}: {tasks: HistoryItem[]; incomplete?:boolean} & ListNavigation) {
  const [expanded, setExpanded] = useState(restore?.expanded ?? false);
  const [query, setQuery] = useState(restore?.query ?? '');
  const [filter, setFilter] = useState<HistoryFilter>(restore?.filter ?? 'all');
  const [priority, setPriority] = useState(restore?.priority ?? false);
  const allButton = useRef<HTMLButtonElement>(null);
  const previousRow = useRef<HTMLButtonElement>(null);
  // 只在返回时定位一次。任务状态改变后可能已不在当前筛选中，轮询和输入不抢焦点。
  useEffect(() => {
    if (restore) (previousRow.current ?? allButton.current)?.focus();
  }, [restore]);
  const {counts,visible,more} = selectHistory(tasks,filter,query,expanded,priority);
  const filtered = filter !== 'all' || !!query.trim();
  function reset() {
    setQuery('');
    setFilter('all');
    allButton.current?.focus();
  }
  if (!tasks.length) return incomplete ? null : <p className="task-empty">还没有协作任务。想改已有程序，点「修改项目」。想做新网页，点「制作网页」。</p>;
  return <div className="project-history">
    {(tasks.length > 1 || filtered) && <div className="history-tools">
      <div className="history-filters" role="group" aria-label="按任务状态筛选">
        {historyFilters.map(([key,label]) => <button key={key} type="button" ref={key === 'all' ? allButton : undefined}
          aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}<span>{incomplete && !counts[key] ? '—' : counts[key]}</span></button>)}
      </div>
      {filter === 'all' && <TaskOrder priority={priority} onChange={setPriority}/>}
      <label className="history-search">
        <Glyph name="search"/>
        <input type="search" aria-label="查找项目任务" value={query} onChange={e => setQuery(e.target.value)}
          placeholder="搜索任务标题或需求"/>
      </label>
      <span className="assistive" role="status">{incomplete ? '已核对的任务中有 ' + counts[filter] + ' 项符合条件' : filtered ? '找到 ' + counts[filter] + ' 项'
        : counts.running ? counts.running + ' 项进行中' : '共 ' + tasks.length + ' 项'}</span>
    </div>}
    {!!visible.length ? <div className="task-list">{visible.map(task =>
      <button type="button" className="task-row" key={task.id} title={taskName(task)}
        ref={task.id === restore?.taskId ? previousRow : undefined}
        onClick={() => onSelect(task.id, {taskId:task.id, filter, query, expanded, priority})}>
        <span className="task-symbol">{task.automatic ? <TaskMark kind="window"/> : <Glyph name="doc"/>}</span>
        <span className="task-row-copy">
          <span className="task-row-name">{taskName(task)}</span>
          <span className="task-next-step">{historyNextStep(task)}</span>
        </span>
        <span className="task-status" data-state={historyGroup(task)}>{taskStatus(task)}</span>
        <time dateTime={task.createdAt}>{dateFormat.format(new Date(task.createdAt))}</time>
        <TaskMark kind="next"/>
      </button>)}</div> : <p className="task-empty">
      {incomplete ? '已读到的任务里没有匹配项，其他任务还需要核对。' : query.trim() ? '没有匹配的任务。' : '暂时没有这类任务。'}
      <button type="button" onClick={reset}>清除筛选</button>
    </p>}
    {more > 0 && <button type="button" className="history-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? '收起任务' : '查看其余 ' + more + ' 项任务'}<Glyph name="down"/></button>}
  </div>;
}

function TaskList({projectId, onSelect, restore}: {projectId: string} & ListNavigation) {
  const {list,error,refresh} = useProjectList(projectId);
  return <>
    <div className="studio-history"><h2><TaskMark kind="history"/>项目任务</h2>
      <button type="button" onClick={() => onSelect('preview-demo')} title="内置示例，不调用模型">试用示例<TaskMark kind="demo"/></button>
      <button type="button" className="web-draft-entry" onClick={() => onSelect('web-draft')}><TaskMark kind="window"/>制作网页</button>
      <button type="button" onClick={() => onSelect('new')} title="修改已有程序、在空文件夹中新建程序，或安排其他任务"><Glyph name="plus"/>修改项目</button>
    </div>
    {error && <div className="warning" role="alert">{error}<button onClick={refresh}>重试</button></div>}
    {!list && !error && <p className="quiet" role="status">正在读取任务…</p>}
    {!error && list?.incomplete && <PartialList refresh={refresh}/>}
    {/* 临时断开时隐藏旧数据，不卸载筛选控件，重试成功后保留用户的查询。 */}
    {list && <div hidden={!!error}><ProjectHistory key={projectId} tasks={list.tasks} incomplete={list.incomplete}
      onSelect={onSelect} restore={restore}/></div>}
  </>;
}

export function CreateTask({project, onCreated, chat}: {
  project: Project; onCreated: (id: string, usedMessage: boolean, destination: 'task' | 'chat') => void;
  chat?: ChatTask & {mode?: ChatTaskMode};
}) {
  // 从聊天打开的表单与项目草稿分开保存，A、B 和每个历史会话也各用自己的草稿。
  const key = chat ? 'chat.' + sourceKey(chat.source) : project.id;
  const [title, setTitle] = useDraft(key + '.title');
  const [draft, setDraft] = useDraft(key + '.goal');
  const [previewId, setPreview] = useDraft(key + '.preview');
  function setGoal(value:string) {
    if (previewId && previewOptions.some(item => value.includes(item.text))) setPreview('');
    setDraft(value);
  }
  const [acceptance, setAcceptance] = useDraft(key + '.acceptance');
  const [origin, setOrigin] = useDraft(key + '.source');
  const [manualMode, setManualMode] = useDraft(key + '.method');
  const [repairSetting, setRepairSetting] = useDraft(key + '.compareRepair');
  const [step, setStep] = useState<LaunchStep>('saving');
  const [savedTask, setSavedTask] = useDraft(key + '.createdTask');
  const [pauseReason, setPauseReason] = useState('');
  const [recovery, setRecovery] = useState(() => pendingRequest(key));
  const [lookup, setLookup] = useState<'checking' | 'missing' | 'offline'>('checking');
  const requestId = useRef(recovery?.requestId);
  const retryId = useRef<string | undefined>(undefined);
  function checkSaved(request: ManualRequest) {
    requestId.current = request.requestId;
    setLookup('checking');
    setRecovery({...request});
  }
  // 刷新或切页后先只读核对；即使查到原任务，也不补发准备副本或启动助手的请求。
  useEffect(() => {
    if (!recovery || savedTask) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    void lookupRequest(project.id, recovery.requestId, signal).then(id => {
      if (controller.signal.aborted) return;
      if (!id) { setLookup('missing'); return; }
      const task = {id, projectId:project.id};
      if (!readTaskSetup(task)) rememberChatMode(task, recovery.mode, recovery.compareRepair, recovery.models);
      setSavedTask(id);
      setPauseReason('已找回上次保存的任务。请打开它查看进度，工作台没有再次启动助手。');
    }).catch(() => { if (!controller.signal.aborted) setLookup('offline'); });
    return () => controller.abort();
  }, [recovery, savedTask, project.id]);
  const monitor = useContext(TaskMonitor);
  const canStartSolo = useContext(AgentContext)?.canStartSolo === true;
  const editor = useRef<HTMLTextAreaElement>(null);
  const [keepDraft, setKeepDraft] = useState(false);
  const incoming = keepDraft ? '' : chat?.source.text ?? '';
  const discussion = chat?.source.discussion;
  const override = manualMode === 'pair' || manualMode === 'compare' || manualMode === 'solo' ? manualMode : undefined;
  const changed = draft !== origin || !!title || !!acceptance || !!override || repairSetting === 'off' ||
    previewOptions.some(item => item.id === previewId);
  const pending = !!incoming && incoming !== origin && changed && incoming !== draft;
  const goal = incoming && incoming !== origin && !pending ? incoming : draft;
  const combined = pending ? [goal, incoming].filter(Boolean).join('\n\n') : '';
  // 只有上次没改过的草稿才直接跟随聊天。带入时保留换行、缩进和原始字符。
  useEffect(() => {
    if (!savedTask && !recovery && incoming && incoming !== origin && !pending) {
      if (incoming !== draft) setManualMode('');
      setGoal(incoming);
      setOrigin(incoming);
    }
  }, [incoming, origin, pending, savedTask, recovery]);
  const preparation = useProjectReady(project, !savedTask && !recovery);
  const empty = preparation.profile?.status === 'empty';
  const [editing, setEditing] = useState<'title' | 'acceptance'>();
  const [showDefaults, setShowDefaults] = useState(false);
  const {busy, error, run, clearError} = useTaskAction();
  const replacing = incoming && incoming !== origin && !pending && incoming !== draft;
  const preset = chat?.mode ?? chat?.source.mode;
  const fixed = (replacing || manualMode !== 'auto') && (preset === 'pair' || preset === 'compare') ? preset : undefined;
  const automatic = !override && !fixed;
  // 切换分工不改变已经展示的检查内容。手写要求始终优先。
  const suggest = !discussion && (!preset || preset === 'auto') && !pending && !acceptance.trim();
  const suggestions = useMemo(() => suggest ? goalChecks(goal) : [], [suggest, goal]);
  const {payload, error: invalid, preview, embedded} = manualTask(goal, title, acceptance, suggestions, previewId);
  const advice = taskMethod(goal.length > manualLimits.goal ? '' : goal, fixed);
  const mode = override ?? advice.mode;
  const compareRepair = repairSetting !== 'off';
  // 只有这次明确输入、且没有未处理的旧草稿，才可直接看安排。这里绝不创建或启动任务。
  const [page, setPage] = useState<'draft' | 'review' | 'edit'>(() =>
    preset === 'auto' && incoming.trim() && !pending && !discussion && !savedTask && !invalid &&
      !chat?.source.fromWorkspace && chat?.source.messageId === undefined && !title && !acceptance &&
      automatic && (!draft || draft === origin || draft === incoming) ? 'review' : 'draft');
  const reviewing = page === 'review';
  useEffect(() => {
    if (page === 'edit') editor.current?.focus();
  }, [page]);
  const choice = <MethodChoice draft reviewing={reviewing} mode={mode} choose={setManualMode} advice={advice}
    compareRepair={compareRepair}
    reset={automatic ? undefined : () => setManualMode('auto')}
    canStartSolo={canStartSolo} disabled={busy || pending || preparation.saving}/>;
  // 项目建议和手写草稿都属于用户选择的内容，只有自动填写且无错误时才允许收起。
  const customized = !!(title.trim() || acceptance.trim());
  const canCollapse = !customized && !invalid && !error;
  const ready = !!goal.trim() && !invalid && !busy && !pending && !preparation.busy;
  const hint = pending ? '先选要用哪份需求。'
    : !goal.trim() ? empty ? '先写下你想做的功能。' : '先写下你想改的地方。'
    : invalid ? '请按上方提示精简内容。'
    : preparation.busy ? '正在准备项目，请稍等。'
    : !preparation.ready ? empty ? '下一步确认如何保存初始版本。' : '下一步先核对项目文件。'
    : '';
  function clearSavedDraft() {
    if (requestId.current) releaseRequest(key, requestId.current);
    requestId.current = retryId.current = undefined;
    setRecovery(undefined);
    setTitle(''); setGoal(''); setAcceptance(''); setManualMode(''); setSavedTask('');
    setRepairSetting(''); setPreview('');
    if (chat) setOrigin('');
  }
  function finish(id: string, destination: 'task' | 'chat' = 'task') {
    clearSavedDraft();
    onCreated(id, !!chat && !keepDraft && chat.source.text === origin, destination);
  }
  function submit(action: {saveOnly:true; models:ManualModels} | {start:unknown}) {
    const expectedBase = preparation.base;
    if (!reviewing || !ready || !expectedBase || savedTask || recovery) return;
    if ('start' in action && mode === 'solo' && !canStartSolo) return;
    void run(async () => {
      const models = 'saveOnly' in action ? action.models : manualStartModels(mode, action.start);
      const reservation = reserveRequest(key, mode, compareRepair, retryId.current, models);
      if (reservation.pending) { checkSaved(reservation.pending); return; }
      const {request} = reservation;
      requestId.current = request.requestId;
      const result = await launchManual({projectId:project.id, payload, expectedBase, mode, requestId:request.requestId}, action, (stage, task) => {
        setStep(stage);
        // 准备副本前记下任务号。断线或刷新后只打开这条任务，不再创建或启动。
        if (stage === 'preparing' && task) {
          rememberChatMode(task, mode, compareRepair, request.models);
          if (pendingRequest(key)?.requestId === request.requestId) setSavedTask(task.id);
        }
      });
      // 任务启动后即使用户已切换项目，也要保留选中的分工并接收完成提醒。
      if (!readTaskSetup(result.task)) rememberChatMode(result.task, mode, compareRepair, request.models);
      if (result.receipt) monitor?.sample(competitionSample(result.task, result.receipt.competition, result.receipt.pair));
      return result;
    }, result => {
      if (!result) return;
      if (result.issue) {
        setSavedTask(result.task.id);
        setPauseReason(result.issue);
      } else finish(result.task.id);
    }, () => {
      const pending = pendingRequest(key);
      if (pending) checkSaved(pending);
      else preparation.refresh();
    });
  }
  const form = <form className="task-form manual-task" aria-label="新建协作任务" onSubmit={e => {
    e.preventDefault();
    if (ready && !reviewing) setPage('review');
  }}>
    <header>
      <h2>{chat ? '核对' + (chat.source.fromWorkspace ? '原项目' : '') + '「' + project.name + '」的需求'
        : empty ? '从零开始' : preparation.busy ? '写下需求' : '修改项目'}</h2>
      <ProjectLocation project={project}/>
      {discussion ? <p>已带入这轮讨论的原问题。你可以改写它，再把想用的建议加入需求或检查要求。原对话会保留。</p>
        : chat ? <p>{chat.source.fromWorkspace && '这次从原项目新建任务，不接着改当前副本。'}
        {keepDraft ? '已保留原草稿，新消息还在聊天里。'
          : !incoming.trim() ? '你可以在这里写需求，确认前还能改分工。'
          : '只带入' + (chat.source.messageId === undefined ? '输入框里的文字' : '你上次发的修改要求') + '，不会带入助手回复。'}
        这里的编辑不影响原对话。</p>
        : <p>写下你的要求，工作台会在本机推荐分工，不用 AI 额度。</p>}
    </header>
    {pending && <section className="automatic-draft">
      <p>上次的草稿有改动。追加消息会保留原设置。只用新消息会重置分工和自动修复选项，重新生成标题和检查要求。</p>
      <details><summary>查看聊天里的新消息</summary><p className="task-prose">{incoming}</p></details>
      <button type="button" disabled={combined.length > manualLimits.goal}
        onClick={() => {setGoal(combined); setOrigin(incoming);}}>追加到需求末尾</button>
      <button type="button" onClick={() => {
        setTitle(''); setAcceptance(''); setManualMode(''); setRepairSetting(''); setPreview(''); setGoal(incoming); setOrigin(incoming);
      }}>只用新消息</button>
      <button type="button" onClick={() => setKeepDraft(true)}>保留原草稿</button>
      {combined.length > manualLimits.goal && <p>追加会超过字数上限。请先选一份保留，再精简内容。</p>}
    </section>}
    <div className="manual-goal">
      <label>{empty ? '想做一个什么样的程序？' : '想做什么？哪些功能要保留？'}
        <textarea ref={editor} required rows={4} maxLength={manualLimits.goal}
          placeholder={empty ? '比如，做一个电脑上用的阅读清单。可以添加书名、标记已读，也能只看还没读完的书。'
            : '比如，给任务列表加一个筛选，能只看未完成的任务。保留原来的添加和删除功能。'}
          value={goal} onChange={e => setGoal(e.target.value)} disabled={busy} readOnly={pending}/>
      </label>
      {embedded ? <p className="preview-hint">需求里已有预览要求，会按原文发送。删掉那段要求后，可以在这里重新选。</p>
        : <div className="manual-preview" role="radiogroup" aria-label="电脑网页预览">
          <span>电脑网页预览</span>
          <div>{[{id:'',label:'不需要'}, ...previewOptions.toReversed()].map(({id,label}) =>
            <label key={id}>
              <input type="radio" name="page-preview" value={id} checked={(preview?.id ?? '') === id}
                disabled={pending || busy} onChange={() => setPreview(id)}/>
              <span>{label}</span>
            </label>)}</div>
        </div>}
      {preview && <p className="preview-hint" role="status">{preview.id === 'interactive'
        ? '会请助手用示例数据做一个能点、能输入的页面。'
        : '会请助手做一张能查看布局和配色的静态网页。'}下一步可查看附加要求。</p>}
    </div>
    {discussion && <DiscussionPicks items={discussion.items} omitted={discussion.omitted}
      goal={goal} acceptance={acceptance} disabled={busy || pending} onGoal={setGoal}
      onAcceptance={next => {setAcceptance(next); setShowDefaults(true);}}/>}
    {choice}
    {preparation.profile && <ProjectProfileCard key={project.id} profile={preparation.profile}
      disabled={busy || preparation.busy || pending} refresh={preparation.profileRefresh} setup={preparation.setup}
      acceptance={payload.acceptance} onUse={setAcceptance}/>}
    {preparation.busy && preparation.panel}
    <section className="manual-defaults" aria-label="任务信息">
      {canCollapse ? <button type="button" className="manual-default-toggle" aria-expanded={showDefaults}
        aria-controls="manual-fields" onClick={() => setShowDefaults(!showDefaults)}>
        <span>自动填写标题和检查要求</span>
        <span>{showDefaults ? '收起' : '查看或修改'}<Glyph name="down"/></span>
      </button> : <strong className="manual-default-heading">任务标题和检查要求</strong>}
      <div className="manual-fields" id="manual-fields" hidden={canCollapse && !showDefaults}
        onFocus={() => setShowDefaults(true)}>
        <p id="manual-defaults">这两项都可以改，清空后会恢复自动填写。</p>
        <label>任务标题
          <input maxLength={manualLimits.title} disabled={busy || pending} aria-describedby="manual-defaults"
            value={editing === 'title' ? title : payload.title} placeholder={payload.title || '根据需求首句生成'}
            onChange={e => { setEditing('title'); setTitle(e.target.value); }} onBlur={() => setEditing(undefined)}/>
        </label>
        <label>怎么检查改得对不对？
          <textarea rows={Math.min(6, Math.max(2, payload.acceptance.split('\n').length + 1))} maxLength={manualLimits.acceptance}
            disabled={busy || pending} aria-describedby="manual-defaults"
            value={editing === 'acceptance' ? acceptance : payload.acceptance} placeholder={payload.acceptance}
            onChange={e => { setEditing('acceptance'); setAcceptance(e.target.value); }} onBlur={() => setEditing(undefined)}/>
        </label>
      </div>
    </section>
    {invalid && <p className="warning" role="alert">{invalid}</p>}
    <footer>
      <p id="manual-scope">{hint && <strong role="status">{hint}</strong>}这一步不会调用模型。<br/>下一步选好模型并确认后，AI 才会修改副本，使用你的账号额度。</p>
      <button type="submit" className="primary" disabled={!ready} aria-describedby="manual-scope">下一步，确认任务</button>
    </footer>
  </form>;
  const content = savedTask && !busy ? <section className="manual-review">
    <h2>任务已保存</h2>
    <ProjectLocation project={project}/>
    <p role="alert" className="warning">{pauseReason || '上次已经建好了任务。先看看它的进度，避免重复启动。'}</p>
    <button type="button" className="primary" onClick={() => finish(savedTask)}>查看已建任务</button>
    <button type="button" className="secondary" onClick={() => {
      // 聊天来源仍在输入框里。先关联原任务，再回到聊天，避免旧内容被重新带入。
      if (chat) return finish(savedTask, 'chat');
      clearSavedDraft(); setPauseReason(''); setPage('draft');
    }}>另写一条需求</button>
  </section> : recovery ? <section className="manual-review" aria-label="核对上次保存">
    <h2>核对上次保存</h2>
    <ProjectLocation project={project}/>
    {lookup === 'checking' ? <p role="status">正在查找上次的任务，不会重新提交。</p> : <>
      <p role="status">{lookup === 'missing' ? '暂时没查到这条任务。可以返回核对需求，再点一次确认。即使上次的任务稍后才保存好，也会使用同一个编号。'
        : '暂时无法确认是否保存成功。请等本地工作台连上后再查，避免重复创建。'}</p>
      {error && lookup === 'missing' && <p className="warning">{error}</p>}
      <div className="task-actions">
        <button type="button" className="secondary" onClick={() => checkSaved(recovery)}>再查一次</button>
        {lookup === 'missing' && <button type="button" className="primary" onClick={() => {
          retryId.current = recovery.requestId;
          clearError();
          setRecovery(undefined);
          setPage('draft');
        }}>返回核对需求</button>}
      </div>
    </>}
  </section> : <>
    {!reviewing && form}
    {page !== 'draft' && <ManualReview project={project} active={reviewing} payload={payload} mode={mode} fromDiscussion={!!discussion}
      showChecks={customized || preset === 'auto' || suggestions.length > 0}
      repairChoice={{enabled:compareRepair, change:enabled => setRepairSetting(enabled ? '' : 'off')}}
      back={() => {setPage('edit'); setShowDefaults(true);}} choice={reviewing && choice} base={preparation.base}
      savingProject={preparation.saving}
      preparation={<>
        {preparation.panel}
        {preparation.ready && !preparation.base && <p role="alert" className="warning">
          还没读到项目版本。请检查工作台是否已更新。<button type="button" onClick={preparation.refresh}>重新检查</button>
        </p>}
      </>}
      disabled={preparation.busy || !!invalid || pending || !goal.trim()} step={busy ? step : undefined} error={error}
        save={models => submit({saveOnly:true, models})} start={body => submit({start:body})}/>}
  </>;
  return chat ? <ChatTaskSheet close={chat.close} saving={busy || preparation.saving}>{content}</ChatTaskSheet> : content;
}

// 同时请求任务数据和详情界面，避免两次等待。
function TaskDetail(props: Omit<ComponentProps<typeof TaskDetails>, 'resource'>) {
  const resource = useTaskInfo(props.id);
  return <TaskDetails {...props} resource={resource}/>;
}

export function ProjectTasks({project, onSession, renderHeader, initialGoal, initialView}: {
  project: Project; onSession: (s: Session) => void; renderHeader: (title: ReactNode) => ReactNode; initialGoal?: string; initialView?: string;
}) {
  // 带入需求时尊重明确选择的入口，修改旧程序与制作网页各自保留草稿。
  const [seed, setSeed] = useState(initialGoal);
  // 检索词只留在当前项目页面内，返回时仍重新读取任务状态。
  const [position, setPosition] = useState<ListPosition>();
  const [view, rememberView] = useDraft(project.id + '.view', 'list', initialView ?? (seed !== undefined ? 'web-draft' : undefined));
  function setView(next: string) {
    setSeed(undefined);
    rememberView(next);
  }
  return <main className={'conversation task-page' + (view === 'list' ? ' studio-home' : '')}>
    {renderHeader(view === 'list' ? <h1>协作任务</h1> :
      <button className="studio-back" onClick={() => setView('list')}><TaskMark kind="back"/>任务列表</button>)}
    <div className="task-scroll" key={view}><div className="task-content">
      {view === 'list' ? <div className="task-library">
        <TaskList projectId={project.id} restore={position} onSelect={(next, from) => {setPosition(from); setView(next);}}/>
      </div>
        : view === 'web-draft' ? <AutomaticStart project={project} initialGoal={seed} onCreated={setView}/>
        : view === 'preview-demo' ? <PreviewDemo/>
        : view === 'new' ? <CreateTask project={project} onCreated={setView}/>
        : <TaskDetail id={view} project={project} onSession={onSession} openTask={setView}/>}
    </div></div>
  </main>;
}
