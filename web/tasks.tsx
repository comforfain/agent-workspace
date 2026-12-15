import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, type Project, type Session, type Slot } from './api';
import { AgentPicker, executionAgentId, ModelHint, useAssignment, useDefaultAgent } from './agents';
import { AutomaticStart } from './automatic-start';
import { PairPanel } from './pair';
import { pairActive, pairStages, type PairRun, type PairStage } from '../shared/pair';
import { useProjectReady } from './project-ready';
import { ProjectProfileCard } from './project-profile';
import { TestCoverage } from './test-coverage';
import type { TestInventory } from '../shared/test-inventory';
import { manualLimits, manualTask, previewOptions } from './manual-task';
import './manual-task.css';
import { Glyph, TaskCover } from './workspace-art';
import { inProgress, type AutomaticStatus } from '../shared/automatic';
import type { WebVersions } from '../shared/web-versions';
import { AutomaticProgress, ManualProgress, OptimizationLine, stages } from './task-progress';
import { taskName } from './task-notices';
import { useListedTasks, useManualTracking, useViewedTask } from './use-task-notices';
import type { Competition, Review } from '../server/competition-store';
import type { AcceptanceRun, AcceptanceSuite } from '../shared/acceptance';
import type { Advice } from '../shared/advice';
import { AcceptancePanel, Evidence, defaultSuite } from './acceptance';
import { CandidateResult, FileComparison } from './candidates';
import { Decision } from './decision';
import { Outcome } from './outcome';
import { hasWebChanges, PreviewDemo, WebPreview } from './preview';
import { FusionForm, laneInProgress } from './fusion';
import { ReviewForm, ReviewRecord } from './review';
import { MergePanel } from './merge';
import './tasks.css';

export { AutomaticProgress };

type TaskStatus = 'awaiting_approval' | 'preparing' | 'ready' | 'blocked' | 'interrupted';
type Target = Slot | 'both';
type TaskWorkspace = {slot: Slot; path: string; branch: string; sessionId: string | null};
type Handoff = {revision: number; target: Target; text: string; createdAt: string; markdownPath: string; jsonPath: string};
type Task = {
  id: string; projectId: string; title: string; goal: string; acceptance: string; baseCommit: string;
  status: TaskStatus; error: string | null; createdAt: string; approvedAt: string | null;
  workspaces: TaskWorkspace[]; handoffs: Handoff[];
  automatic?: AutomaticStatus;
  pairStage?: PairStage;
};
type CompetitionResponse = {competition: Competition | null; pair?: PairRun; testInventory?: TestInventory;
  continuation?: {choice: string; snapshotHash: string}};
type TaskBindings = {task: Task; update: (task: Task) => void; refresh: () => void};
const statuses: Record<TaskStatus, string> = {
  awaiting_approval: '等你确认', preparing: '正在准备工作区', ready: '查看任务', blocked: '需要处理', interrupted: '准备中断',
};
const targets: Record<Target, string> = {A: '只给 A', B: '只给 B', both: 'A 和 B'};
const dateFormat = new Intl.DateTimeFormat('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
const taskPath = (id: string) => '/tasks/' + encodeURIComponent(id);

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

function useDraft(key: string, fallback = '', initial?: string): [string, (value: string) => void] {
  const storageKey = 'agent-workspace.task.' + key;
  const [value, setValue] = useState(() => {
    if (initial !== undefined) return initial;
    try { return sessionStorage.getItem(storageKey) ?? fallback; } catch { return fallback; }
  });
  useEffect(() => {
    if (initial === undefined) return;
    try {
      if (initial === fallback) sessionStorage.removeItem(storageKey);
      else sessionStorage.setItem(storageKey, initial);
    } catch { /* 禁用存储时使用本页状态。 */ }
  }, [initial, storageKey, fallback]);
  function change(next: string) {
    setValue(next);
    try {
      if (next === fallback) sessionStorage.removeItem(storageKey);
      else sessionStorage.setItem(storageKey, next);
    } catch { /* 当前标签页仍保留草稿。 */ }
  }
  return [value, change];
}

function useTaskResource<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const version = useRef(0);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    // 切换任务后，迟到的合并回执无需再触发旧任务的查询。
    if (!mounted.current) return;
    const versionAtStart = ++version.current;
    try {
      const result = await api<T>(path);
      if (version.current !== versionAtStart) return;
      setData(result);
      setError('');
    } catch (reason) {
      if (version.current === versionAtStart) setError(reason instanceof Error ? reason.message : '无法读取任务。');
    }
  }, [path]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    window.addEventListener('workspace-state', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      mounted.current = false;
      ++version.current;
      window.removeEventListener('workspace-state', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
  function update(value: T) {
    ++version.current;
    setData(value);
    setError('');
  }
  return {data, error, refresh, update};
}

function useTaskAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function run<T>(request: () => Promise<T>, done: (value: T) => void, recover?: () => void) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await request();
      // 切项目或切任务后，旧响应不能替用户打开另一个会话。
      if (mounted.current) done(result);
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : '操作失败。');
        recover?.();
      }
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return {busy, error, run};
}

// 只在任务实际进行时补查，避免等到重新打开任务才看到阶段变化。
function useTaskPolling(active: boolean, refresh: () => Promise<void>, delay = 1800) {
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    async function poll() {
      await refresh();
      if (!stopped) timer = window.setTimeout(poll, delay);
    }
    let timer = window.setTimeout(poll, delay);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [active, refresh, delay]);
}

type HistoryItem = Pick<Task, 'id' | 'title' | 'goal' | 'status' | 'createdAt' | 'automatic' | 'pairStage'>;

function historyActive(task: HistoryItem) {
  return pairActive(task.pairStage) || inProgress(task.automatic);
}

function taskStatus(task: HistoryItem) {
  if (task.pairStage) return pairStages[task.pairStage];
  return task.automatic ? stages[task.automatic.stage] : statuses[task.status];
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
        <span data-running={historyActive(task) || undefined}>{taskStatus(task)}</span>
        <time dateTime={task.createdAt}>{dateFormat.format(new Date(task.createdAt))}</time>
      </button>)}</div> :
      <button type="button" className="recent-demo" disabled={disabled} onClick={() => onSelect('preview-demo')}>
        <TaskCover index={0}/><strong>看看两版网页有什么不同</strong>
        <span>打开内置示例，不调用模型</span><Glyph name="arrow"/>
      </button>}
  </section>;
}

export function RecentTasks({projectId, ...props}: RecentProps & {projectId: string}) {
  const {data, error, refresh} = useTaskResource<{tasks: Task[]}>('/projects/' + encodeURIComponent(projectId) + '/tasks');
  useListedTasks(data?.tasks);
  useTaskPolling(!!data?.tasks.some(historyActive), refresh, 4000);
  // 读取失败时不可把历史误报为空，问答和新建入口仍可使用。
  if (error) return <p className="warning" role="alert">暂时无法读取最近协作<button type="button" onClick={refresh}>重试</button></p>;
  return data ? <RecentCards tasks={data.tasks} {...props}/> : null;
}

export function ProjectHistory({tasks, onSelect}: {tasks: HistoryItem[]; onSelect: (id: string) => void}) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const matches = term ? tasks.filter(task => task.title.toLowerCase().includes(term) || task.goal.toLowerCase().includes(term)) : tasks;
  const running = matches.filter(historyActive);
  const past = matches.filter(task => !historyActive(task));
  const limit = Math.max(1, 4 - running.length);
  const all = expanded || !!term;
  const visible = [...running, ...(all ? past : past.slice(0, limit))];
  if (!tasks.length) return <p className="task-empty">还没有协作任务。想改已有程序，点「修改项目」。想做新网页，在上面写下需求。</p>;
  return <>
    {tasks.length > 4 && <div className="task-find">
      <input type="search" aria-label="查找项目任务" value={query} onChange={e => setQuery(e.target.value)}
        placeholder="搜索任务标题或需求"/>
      <span role="status">{term ? '找到 ' + matches.length + ' 项' : running.length ? running.length + ' 项进行中' : '共 ' + tasks.length + ' 项'}</span>
    </div>}
    {!!visible.length ? <div className="task-list">{visible.map(task =>
      <button type="button" className="task-row" key={task.id} title={task.title} onClick={() => onSelect(task.id)}>
        <span className="task-symbol"><TaskMark kind="window"/></span>
        <span className="task-row-name">{taskName(task)}</span>
        <span className="task-status" data-state={historyActive(task) ? 'running' : task.automatic?.stage ?? task.status}>
          {taskStatus(task)}</span>
        <time dateTime={task.createdAt}>{dateFormat.format(new Date(task.createdAt))}</time>
        <TaskMark kind="next"/>
      </button>)}</div> : <p className="task-empty">没有找到任务。换个关键词，或清空搜索框查看全部任务。</p>}
    {!term && past.length > limit && <button type="button" className="history-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? '收起任务' : '查看其余 ' + (past.length - limit) + ' 项任务'}</button>}
  </>;
}

function TaskList({path, onSelect, onCreate, onDemo}: {path: string; onSelect: (id: string) => void; onCreate: () => void; onDemo: () => void}) {
  const {data, error, refresh} = useTaskResource<{tasks: Task[]}>(path);
  useListedTasks(data?.tasks);
  useTaskPolling(!!data?.tasks.some(historyActive), refresh, 4000);
  return <>
    <div className="studio-history"><h2><TaskMark kind="history"/>项目任务</h2>
      <button type="button" onClick={onDemo} title="内置示例，不调用模型">试用示例<TaskMark kind="demo"/></button>
      <button type="button" onClick={onCreate} title="修改已有程序、在空文件夹中新建程序，或安排其他任务">修改项目</button>
    </div>
    {error && <div className="warning" role="alert">{error}<button onClick={refresh}>重试</button></div>}
    {!data && !error && <p className="quiet" role="status">正在读取任务…</p>}
    {data && <ProjectHistory tasks={data.tasks} onSelect={onSelect}/>}
  </>;
}

export function CreateTask({project, path, onCreated, initialGoal}: {
  project: Project; path: string; onCreated: (id: string) => void; initialGoal?: string;
}) {
  const [title, setTitle] = useDraft(project.id + '.title');
  const [draft, setGoal] = useDraft(project.id + '.goal');
  const [incoming, setIncoming] = useState(initialGoal?.trim() || '');
  const pending = !!incoming && !!draft.trim() && draft.trim() !== incoming;
  const goal = incoming && !draft.trim() ? incoming : draft;
  // 仅填入空草稿。存在旧需求时，在用户决定追加前不得替换或提交。
  useEffect(() => {
    if (incoming && !draft.trim()) setGoal(incoming);
  }, [incoming, draft]);
  const preparation = useProjectReady(project, true);
  const [acceptance, setAcceptance] = useDraft(project.id + '.acceptance');
  const [editing, setEditing] = useState<'title' | 'acceptance'>();
  const {busy, error, run} = useTaskAction();
  const {payload, error: invalid} = manualTask(goal, title, acceptance);
  const ready = !!goal.trim() && !invalid && !busy && !pending && preparation.ready;
  return <form className="task-form manual-task" aria-label="新建协作任务" onSubmit={e => {
    e.preventDefault();
    if (!ready) return;
    void run(() => api<Task>(path, payload), task => {
      setTitle(''); setGoal(''); setAcceptance(''); onCreated(task.id);
    }, preparation.refresh);
  }}>
    <header>
      <h2>修改项目</h2>
      <p>告诉 AI 你想在「{project.name}」里做什么。下一步选「双人协作」，让 A 动手、B 检查，也可以选「两人各做一版」。</p>
    </header>
    {preparation.profile && <ProjectProfileCard key={project.id} profile={preparation.profile}
      disabled={busy || preparation.busy} refresh={preparation.profileRefresh} setup={preparation.setup}
      acceptance={payload.acceptance} onUse={setAcceptance}/>}
    {preparation.panel}
    {incoming && (pending ? <section className="automatic-draft">
      <p>这里有一份没写完的需求。要把聊天里的文字加到末尾吗？原对话会保留。</p>
      <details><summary>查看带入的文字</summary><p className="task-prose">{incoming}</p></details>
      <button type="button" disabled={goal.length + incoming.length + 2 > manualLimits.goal}
        onClick={() => {setGoal(goal + '\n\n' + incoming); setIncoming('');}}>追加到需求末尾</button>
      <button type="button" onClick={() => setIncoming('')}>保留原草稿</button>
      {goal.length + incoming.length + 2 > manualLimits.goal && <p>追加会超过字数上限，请先精简原草稿。</p>}
    </section> : <p className="quiet" role="status">已带入会话中的需求，还没有发送给助手。</p>)}
    <div className="manual-goal">
      <label>想做什么？哪些功能要保留？
        <textarea required rows={4} maxLength={manualLimits.goal} placeholder="比如，给任务列表加一个筛选，能只看未完成的任务。保留原来的添加和删除功能。"
          value={goal} onChange={e => {if (!pending || !e.target.value.trim()) setIncoming(''); setGoal(e.target.value);}} disabled={busy}/>
      </label>
      <details>
        <summary>添加网页预览要求</summary>
        <p>想试试按钮能不能用，选可操作的预览。只想看布局和配色，选外观预览。选好后会自动加到需求末尾。</p>
        <div className="task-actions">{previewOptions.map(({file, label, text}) => {
          const included = goal.includes(file);
          return <button key={file} type="button" className="secondary" disabled={busy || included || pending}
            onClick={() => {setIncoming(''); setGoal([goal, text].filter(Boolean).join('\n'));}}>
            {included && '已'}{label}
          </button>;
        })}</div>
      </details>
    </div>
    <section className="manual-defaults" aria-label="任务信息">
      <p id="manual-defaults">下面两项由工作台自动填写。可以直接改，清空后会恢复默认内容。</p>
      <label>任务标题
        <input maxLength={manualLimits.title} disabled={busy} aria-describedby="manual-defaults"
          value={editing === 'title' ? title : payload.title} placeholder={payload.title || '根据需求首句生成'}
          onChange={e => { setEditing('title'); setTitle(e.target.value); }} onBlur={() => setEditing(undefined)}/>
      </label>
      <label>怎么检查改得对不对？
        <textarea rows={2} maxLength={manualLimits.acceptance} disabled={busy} aria-describedby="manual-defaults"
          value={editing === 'acceptance' ? acceptance : payload.acceptance} placeholder={payload.acceptance}
          onChange={e => { setEditing('acceptance'); setAcceptance(e.target.value); }} onBlur={() => setEditing(undefined)}/>
      </label>
    </section>
    {(invalid || error) && <p className="warning" role="alert">{invalid || error}</p>}
    <footer>
      <p id="manual-scope">创建任务只保存需求，不会调用模型。<br/>下一步选好模型并确认后，AI 才会修改副本，使用你的账号额度。</p>
      <button type="submit" className="primary" disabled={!ready} aria-describedby="manual-scope">{busy ? '正在创建…' : '创建任务'}</button>
    </footer>
  </form>;
}

function WorkspaceCard({item, id, onSession}: {item: TaskWorkspace; id: string; onSession: (s: Session) => void}) {
  const agent = useDefaultAgent();
  const [inspection, setInspection] = useState<{head: string; changedFiles: string[]} | null>(null);
  const {busy, error, run} = useTaskAction();
  const base = taskPath(id) + '/workspaces/' + item.slot;
  return <article className="task-worktree">
    <h4>项目副本 {item.slot}</h4><dl className="task-meta">
      <dt>分支</dt><dd><code>{item.branch}</code></dd><dt>目录</dt><dd><code>{item.path}</code></dd>
      {inspection && <><dt>当前提交</dt><dd><code>{inspection.head}</code></dd></>}
    </dl>
    <div className="task-actions">
      <button className="secondary" disabled={busy} onClick={() => {
        setInspection(null);
        void run(() => api<{head: string; changedFiles: string[]}>(base), setInspection);
      }}>{inspection ? '刷新改动' : '查看改动'}</button>
      <button className="secondary" disabled={busy || !agent?.installed || !agent.capabilities.readOnly} onClick={() => void run(() => api<Session>(base + '/session', {}), onSession)}>问问 AI，不改文件</button>
    </div>
    {inspection && (inspection.changedFiles.length
      ? <ul className="task-files">{inspection.changedFiles.map(file => <li key={file}><code>{file}</code></li>)}</ul>
      : <p className="quiet">这份副本没有改动。</p>)}
    {error && <p className="warning" role="alert">{error}</p>}
  </article>;
}

function ArchivedRun({path}: {path: string}) {
  const {data, error, refresh} = useTaskResource<{run: AcceptanceRun; review?: Review; reviews?: Review[]}>(path);
  return <>
    {error && <div className="warning" role="alert">{error}<button onClick={refresh}>重试</button></div>}
    {!data && !error && <p role="status">正在读取历史验收…</p>}
    {data && <Evidence run={data.run} archived/>}
    {data?.review && <ReviewRecord review={data.review} archived/>}
    {data?.reviews && data.reviews.length > 1 && <details className="acceptance-results">
      <summary>此前的审查记录（{data.reviews.length - 1}）</summary>
      {data.reviews.slice(0, -1).reverse().map(review => <ReviewRecord key={review.id} review={review} archived/>)}
    </details>}
  </>;
}

function TaskCompetition({task, update: updateTask, refresh: refreshTask, openTask}: TaskBindings & {openTask: (id: string) => void}) {
  const {id} = task;
  const path = taskPath(id) + '/competition';
  const {data, error: readError, refresh, update} = useTaskResource<CompetitionResponse>(path);
  const {busy, error, run} = useTaskAction();
  const acceptance = useTaskAction();
  const fusionAction = useTaskAction();
  const review = useTaskAction();
  const handoff = useTaskAction();
  const [mergePending, setMergePending] = useState(false);
  const [syncingMerge, setSyncingMerge] = useState(false);
  const [historyId, setHistoryId] = useState('');
  const [asking, setAsking] = useState(false);
  const [advice, setAdvice] = useState<Advice>();
  const competition = data?.competition;
  const [mode, setMode] = useState<'pair' | 'compare'>('pair');
  const [allowRepair, setAllowRepair] = useState(true);
  const [pairBusy, setPairBusy] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const choose = data && !competition && !data.pair && !task.automatic && !data.continuation;
  const showPair = !!data?.pair || !!data?.continuation || (choose && mode === 'pair');
  const track = useManualTracking(task, competition);
  // 启动回执到达时页面可能已切走。只登记执行，不从回调切换当前项目。
  async function startRun(url: string, request: unknown) {
    const result = await api<CompetitionResponse>(url, request);
    track(result.competition);
    return result;
  }
  const closed = !!competition?.merge || ['merged', 'rolled_back', 'merge_interrupted'].includes(competition?.workflow ?? '');
  const merging = mergePending || syncingMerge;
  // 确认请求会先返回本地回执。等任务记录刷新后，才能依据最新状态开放其他操作。
  const refreshAfterMerge = useCallback(() => {
    setSyncingMerge(true);
    void refresh();
  }, [refresh]);
  useEffect(() => { setSyncingMerge(false); }, [data, readError]);
  const active = !closed && (competition?.status === 'running' || competition?.status === 'cancelling');
  const fusion = competition?.fusion;
  const saved = competition?.acceptance;
  const fusionPath = taskPath(id) + '/fusion';
  const fusing = laneInProgress(fusion);
  const checking = !closed && competition?.workflow === 'verifying';
  const polling = !closed && (active || fusing || checking);
  const canReview = !closed && !polling && saved && saved.id !== fusion?.baseRunId;
  const candidates = competition?.candidates ?? [];
  const implementations = candidates.filter(item => item.kind === 'implementation');
  const needsCheck = !saved || saved.legacy || saved.id === fusion?.baseRunId;
  const direct = competition?.finishedAt && !closed && !saved && !polling && !competition.review &&
    !competition.history?.length && !fusion && !task.automatic &&
    candidates.some(c => c.executions.at(-1)?.status === 'succeeded' && c.executions.at(-1)?.files.length);
  const hasPreview = competition && !polling && hasWebChanges(competition, !!direct);
  const showExecutions = !polling && !hasPreview && (needsCheck || candidates.some(item => item.executions.at(-1)?.error));
  const executionCards = <div className="worktree-grid competition-grid">{candidates.map(item =>
    <CandidateResult candidate={item} fusion={item.slot === fusion?.slot ? fusion : undefined} key={item.id}/>)}</div>;
  const suite = competition && defaultSuite(competition);
  const locked = merging || !!readError || asking || acceptance.busy || checking || fusing || fusionAction.busy || review.busy;
  function check(suite: AcceptanceSuite, expectedRunId: string | null, done?: () => void) {
    if (!competition || closed || locked || active) return;
    void acceptance.run(() => api<CompetitionResponse>(taskPath(id) + '/acceptance', {
      competitionId: competition.id, suite, expectedRunId, confirmRun: true,
    }), value => { update(value); done?.(); }, refresh);
  }
  const first = useAssignment();
  const second = useAssignment();
  const canStop = (item: typeof candidates[number]) => first.agents.some(agent =>
    agent.id === executionAgentId(item.executions.at(-1)!) && agent.capabilities.cancellation);
  useTaskPolling(polling || pairActive(data?.pair?.stage), refresh, 1500);
  const mergePanel = competition && <MergePanel competition={competition} onRefresh={refreshAfterMerge} onBusy={setMergePending}
    disabled={locked || busy || handoff.busy}/>;
  return <>
    <section className="task-main">
      {readError && <div className="warning" role="alert">{readError}<button onClick={refresh}>重新读取</button></div>}
      {!data && !readError && <p className="quiet" role="status">正在读取执行记录…</p>}
      {data && !readError && !competition && !data.pair &&
        <TestCoverage inventory={data.testInventory} refresh={refresh}/>}
      {choose && <div role="group" className="task-method" aria-label="选择协作方式">
        <button type="button" disabled={busy || pairBusy} aria-pressed={mode === 'pair'} onClick={() => setMode('pair')}>双人协作</button>
        <button type="button" disabled={busy || pairBusy} aria-pressed={mode === 'compare'} onClick={() => setMode('compare')}>两人各做一版</button>
      </div>}
      {showPair && <PairPanel taskId={id} projectId={task.projectId} pair={data?.pair ?? null} refresh={refresh} onBusy={setPairBusy}
        testInventory={data?.testInventory}
        openTask={openTask} continuation={data?.continuation}
        disabled={!!readError || handoff.busy || busy} workspace={task.workspaces.find(item => item.slot === 'A')?.path ?? ''}/>}
      {data && !competition && !showPair && <div className="approval-panel">
        <h3>A 和 B 各做一版，完成后你可以对比</h3>
        <p>两位助手各改一份副本，原项目不变。开始后会用你账号里的 AI 额度。</p>
        <div className="worktree-grid agent-pair">
          <AgentPicker slot="A" selection={first} busy={busy}/>
          <AgentPicker slot="B" selection={second} busy={busy}/>
        </div>
        <ModelHint/>
        <label className="result-agree"><input type="checkbox" checked={allowRepair} disabled={busy}
          onChange={e => setAllowRepair(e.target.checked)}/>检查出问题时，让对应的助手再改一次</label>
        <p>最多调用 AI {allowRepair ? 4 : 2} 次。检查在这台电脑上进行。{allowRepair
          ? '需要修复时，助手会收到问题说明。改完再检查一次，然后停下。'
          : '发现问题只告诉你，不会让助手再改。'}</p>
        <button className="primary" disabled={busy || !!readError || !first.allowed || !second.allowed}
          onClick={() => void run(() => startRun(path, {
            confirmWrite: true, confirmRepair: allowRepair, assignments: {A: first.value, B: second.value},
          }), update, refresh)}>
          {busy ? '正在启动…' : '确认让两人各做一版'}</button>
      </div>}
      {competition && <>
        {historyId && <div className="task-actions" role="status">你在查看一轮旧的检查记录。
          <button className="secondary" onClick={() => setHistoryId('')}>回到最新结果</button>
        </div>}
        {!historyId && <>
          {polling && <ManualProgress taskId={id} competition={competition} unavailable={!!readError}>
            {active && <button className="stop" disabled={busy || competition.status === 'cancelling' || !implementations.every(canStop)} onClick={() =>
              void run(() => api<CompetitionResponse>(path + '/cancel', {}), update, refresh)}>
              {busy || competition.status === 'cancelling' ? '正在停止…' : '停止两位助手'}</button>}
            {fusion?.status === 'running' && <button className="stop"
              disabled={fusionAction.busy || !candidates.some(item => item.slot === fusion.slot && canStop(item))} onClick={() =>
                void fusionAction.run(() => api<CompetitionResponse>(fusionPath + '/cancel', {fusionId: fusion.id}), update, refresh)}>
              {fusionAction.busy ? '正在停止…' : '停止融合 C'}</button>}
          </ManualProgress>}
          {!closed && fusion && fusionAction.error && <p className="warning" role="alert">{fusionAction.error}</p>}
          {closed && mergePanel}
          {(hasPreview || direct) && <WebPreview key={[competition.id, saved?.id, ...candidates.map(c => c.executions.at(-1)?.id)].join('.')}
            tools={direct ? {openTask, projectId: task.projectId, testInventory: data?.testInventory,
              onBusy: setMergePending, onRecorded: () => setRecorded(true)} : undefined}
            actionsOnly={!hasPreview} recorded={recorded}
            competition={competition} title={taskName(task)} closed={closed} busy={asking} onBusy={setAsking} disabled={locked || handoff.busy}
            starting={fusionAction.busy} startError={fusionAction.error}
            onStart={request => void fusionAction.run(
              () => startRun(taskPath(id) + '/preview/fusion', request), update, refresh)}/>}
          {!recorded && !task.automatic && !closed && !polling && fusion?.kind !== 'web' && needsCheck && (!hasPreview || suite) && <div className="decision-brief">
            <h3>{saved?.legacy ? '旧记录需要重新检查' : suite ? '检查一下各方案的效果' : '先看看各方案做了什么'}</h3>
            {suite ? <>
              <p>用同样的 {suite.cases.length} 个示例检查 {candidates.map(item => item.slot).join('、')}，完成后可对照结果。只在本机运行，不消耗模型额度。</p>
              <div className="task-actions"><button className="primary" disabled={locked} onClick={() => check(suite, saved?.id ?? null)}>
                {acceptance.busy ? '正在检查…' : '开始本地检查'}</button></div>
            </> : <p>当前没有可直接运行的示例。下方可以查看每版的说明和文件改动。自动检查仅支持单文件 JavaScript 函数。要对比网页外观，可以在新建任务时加入网页预览要求。</p>}
          </div>}
          {canReview && !saved.legacy && <Decision key={saved.id} competition={competition}
            disabled={locked || handoff.busy} busy={asking} onBusy={setAsking} advice={advice} onAdvice={setAdvice}/>}
          {(closed || canReview) && <Outcome competition={competition}/>}
          {canReview && !saved.legacy && <ReviewForm key={saved.id + '.' + (competition.review?.id ?? '')}
            run={saved} competition={competition} disabled={locked} busy={review.busy} error={review.error}
            recommended={advice?.runId === saved.id ? advice.choice : null}
            onChoose={choice => void review.run(() => api<CompetitionResponse>(taskPath(id) + '/review', {
              competitionId: competition.id, expectedRunId: saved.id, expectedReviewId: competition.review?.id ?? null, choice,
            }), update, refresh)}>
            {mergePanel}
          </ReviewForm>}
          {!closed && !fusion && competition.status === 'succeeded' && saved && !needsCheck && <details className="fusion-option">
            <summary>想把两版的优点合在一起？生成方案 C</summary>
            <FusionForm run={saved} disabled={locked} busy={fusionAction.busy}
              error={fusionAction.error} onStart={(keepA, keepB, expectedRunId, assignment) => {
                void fusionAction.run(() => startRun(fusionPath, {
                  competitionId: competition.id, expectedRunId, keepA, keepB, assignment, confirmWrite: true,
                }), update, refresh);
              }}/>
          </details>}
          {showExecutions && executionCards}
          {acceptance.error && needsCheck && <p className="warning" role="alert">{acceptance.error}</p>}
        </>}
        {!recorded && !active && fusion?.kind !== 'web' && <details className="task-extra" onToggle={event => {
          if (!event.currentTarget.open && historyId) setHistoryId('');
        }}>
          <summary>{closed ? '之前检查了什么，选了哪版' : saved ? '查看检查记录或再测一次' : '更多选项 · 自己添加检查用的例子'}</summary>
          <AcceptancePanel key={competition.id} competition={competition} busy={acceptance.busy || checking}
            historyId={historyId} onHistory={setHistoryId} readOnly={closed} historyLocked={merging || asking}
            disabled={closed || locked} error={needsCheck ? '' : acceptance.error} onRun={check}>
            {historyId && <ArchivedRun key={historyId} path={taskPath(id) + '/acceptance/' + encodeURIComponent(historyId)}/>}
          </AcceptancePanel>
          {!historyId && closed && competition.review && <ReviewRecord review={competition.review} archived={false}/>}
        </details>}
        {!historyId && <details className="task-extra">
          <summary>看改了哪些代码、用了多少额度</summary>
          {competition.handoffRevision != null && <p className="competition-model">共同交接 v{competition.handoffRevision}</p>}
          {!showExecutions && executionCards}
          <FileComparison key={competition.id + '.files'} competition={competition}/>
        </details>}
      </>}
      {error && <p className="warning" role="alert">{error}</p>}
    </section>
    {((!recorded && !closed && !data?.pair && !competition?.finishedAt) || task.handoffs.length > 0) && <details className="task-extra">
      <summary>{recorded || closed || data?.pair || competition?.finishedAt ? '之前给 AI 的补充说明' : '给 AI 补充说明'}</summary>
      <TaskHandoffs task={task} update={updateTask} refresh={refreshTask} action={handoff}
        readOnly={recorded || closed || !!data?.pair || !!competition?.finishedAt} disabled={!data || !!readError || pairBusy || merging || asking || fusionAction.busy || fusing}/>
    </details>}
  </>;
}

function TaskHandoffs({task, update, refresh, action, readOnly, disabled}: TaskBindings & {
  action: ReturnType<typeof useTaskAction>; readOnly: boolean; disabled: boolean;
}) {
  const [text, setText] = useDraft(task.id + '.handoff');
  const [target, setTarget] = useDraft(task.id + '.target', 'both');
  const [base, setBase] = useDraft(task.id + '.revision');
  const {busy, error, run} = action;
  const sorted = [...task.handoffs].sort((a, b) => b.revision - a.revision);
  const latest = sorted[0]?.revision ?? 0;
  const stale = !!text.trim() && base !== '' && Number(base) !== latest;
  if (readOnly && !sorted.length) return null;
  return <section className="task-section"><h3>补充说明</h3>
    {sorted.length > 0 && <div className="handoff-history">{sorted.map(handoff =>
      <details key={handoff.revision}><summary><strong>v{handoff.revision}</strong> · {targets[handoff.target]}<time>{dateFormat.format(new Date(handoff.createdAt))}</time></summary>
        <p className="task-prose">{handoff.text}</p><dl className="task-meta"><dt>Markdown</dt><dd><code>{handoff.markdownPath}</code></dd><dt>JSON</dt><dd><code>{handoff.jsonPath}</code></dd></dl>
      </details>)}</div>}
    {!readOnly && <form className="task-form handoff-form" onSubmit={e => {
      e.preventDefault();
      if (disabled || stale || !text.trim()) return;
      void run(() => api<Task>(taskPath(task.id) + '/handoffs', {target, text, expectedRevision: base ? Number(base) : latest}),
        result => { update(result); setText(''); setBase(''); }, refresh);
    }}>
      <label>发给谁<select value={target} disabled={busy} onChange={e => setTarget(e.target.value)}>
        <option value="both">A 和 B</option><option value="A">只给 A</option><option value="B">只给 B</option>
      </select></label>
      <label>还要注意什么？<textarea rows={3} value={text} required disabled={busy} onChange={e => {
        if (!text.trim() || base === '') setBase(String(latest));
        setText(e.target.value);
      }} placeholder="记录已完成事项、待处理问题和相关文件。"/></label>
      {error && <p className="warning" role="alert">{error}</p>}
      {stale && <div className="warning" role="alert">刚刚有了新的补充说明，请先看上面的第 {latest} 条。<button type="button" onClick={() => setBase(String(latest))}>我看过了</button></div>}
      <button className="primary" disabled={disabled || busy || stale || !text.trim()}>{busy ? '正在保存…' : '保存补充说明'}</button>
    </form>}
  </section>;
}

function ActiveOptimization({id}: {id: string}) {
  const {data, error, refresh} = useTaskResource<{versions: WebVersions}>(taskPath(id) + '/preview/versions');
  useTaskPolling(true, refresh, 2000);
  if (error) return <p role="status" className="quiet">暂时无法读取优化进度，稍后自动更新。</p>;
  return data && <OptimizationLine versions={data.versions}/>;
}

function LiveTask({id, status, busy, cancel, stale}: {
  id: string; status: AutomaticStatus; busy: boolean; cancel: () => void; stale: boolean;
}) {
  const {data, error, refresh} = useTaskResource<CompetitionResponse>(taskPath(id) + '/competition');
  const record = data?.competition;
  const {stage} = status;
  // 工作台广播、阶段回执和执行记录各自到达。阶段交接时主动对齐，读完整份结果后停止重复拉取改动内容。
  const lastStage = useRef(stage);
  useEffect(() => {
    if (lastStage.current === stage) return;
    lastStage.current = stage;
    void refresh();
  }, [stage, refresh]);
  const writing = ['implementing', 'repairing', 'fusing', 'stopping'].includes(stage);
  const pending = !!error || (stage !== 'preparing' && !record) || record?.status === 'running'
    || record?.status === 'cancelling' || laneInProgress(record?.fusion)
    || (stage === 'checking' && !!status.resuming);
  useTaskPolling(writing || pending, refresh, 2000);
  return <AutomaticProgress status={status} busy={busy} cancel={cancel} taskId={id} competition={record}
    stale={stale} unavailable={!!error} refresh={refresh}
    optimization={<ActiveOptimization id={id}/>}/>;
}

function TaskDetail({id, onSession, openTask}: {id: string; onSession: (session: Session) => void; openTask: (id: string) => void}) {
  const {data: task, error: readError, refresh, update} = useTaskResource<Task>(taskPath(id));
  useViewedTask(readError ? null : task);
  const {busy, error, run} = useTaskAction();
  const automatic = task?.automatic;
  const running = inProgress(automatic);
  useTaskPolling(running, refresh);
  const requirements = task && <dl className="task-meta task-requirements">
    <dt>你的要求</dt><dd className="task-prose">{task.goal}</dd>
    <dt>怎样算完成</dt><dd className="task-prose">{task.acceptance}</dd>
    <dt>原项目版本</dt><dd><code title={task.baseCommit}>{task.baseCommit.slice(0, 12)}</code></dd>
  </dl>;
  return <>
    {readError && <div className="warning" role="alert">{readError}<button onClick={refresh}>重试</button></div>}
    {!task && !readError && <p role="status" className="quiet">正在读取任务…</p>}
    {task && <>
      <div className="task-section-heading studio-title"><h2 title={task.title}>{taskName(task)}</h2>
        {!running && task.status !== 'ready' && <span className="task-status">{statuses[task.status]}</span>}
      </div>
      {task.error && <p className="warning" role="alert">{task.error}</p>}
      {automatic?.message && automatic.message !== task.error && !(automatic.pipeline && automatic.stage === 'complete') && <p
        className={automatic.stage === 'complete' ? 'automatic-summary' : 'warning'} role="status">{automatic.message}</p>}
      {running && automatic ? <>
        <LiveTask key={id} id={id} status={automatic} busy={busy} stale={!!readError}
          cancel={() => void run(() => api(taskPath(id) + '/automatic/cancel', {}), refresh, refresh)}/>
        {error && <p className="warning" role="alert">{error}</p>}
      </> : task.status === 'ready' ? <>
        <TaskCompetition key={automatic?.stage} task={task} update={update} refresh={refresh} openTask={openTask}/>
        <details className="task-extra"><summary>查看你的要求和项目副本</summary>
          {requirements}
          <div className="worktree-grid competition-grid">{task.workspaces.map(item =>
            <WorkspaceCard key={item.slot} item={item} id={task.id} onSession={onSession}/>)}</div>
        </details>
      </> : <>
        {requirements}
        <section className="task-section"><h3>准备项目副本</h3>
          {task.status === 'preparing' ? <p className="quiet" role="status">正在准备两个项目副本。</p>
          : <div className="approval-panel"><p>先在这台电脑上给两位助手各准备一份项目副本。原文件不动，这一步不用 AI 额度。接下来再选模型。</p>
            <button className="primary" disabled={busy || !!readError} onClick={() => void run(() => api<Task>(taskPath(task.id) + '/approve', {}), update, refresh)}>
              {busy ? '正在准备副本…' : '创建副本并选择模型'}</button></div>}
          {error && error !== task.error && <p className="warning" role="alert">{error}</p>}
        </section>
      </>}
    </>}
  </>;
}

export function ProjectTasks({project, onSession, renderHeader, initialGoal, initialView}: {
  project: Project; onSession: (s: Session) => void; renderHeader: (title: ReactNode) => ReactNode; initialGoal?: string; initialView?: string;
}) {
  // 带入需求时尊重明确选择的入口，修改旧程序与制作网页各自保留草稿。
  const [seed, setSeed] = useState(initialGoal);
  const [view, rememberView] = useDraft(project.id + '.view', 'list', initialView ?? (seed !== undefined ? 'list' : undefined));
  function setView(next: string) {
    setSeed(undefined);
    rememberView(next);
  }
  const path = '/projects/' + encodeURIComponent(project.id) + '/tasks';
  return <main className={'conversation task-page' + (view === 'list' ? ' studio-home' : '')}>
    {renderHeader(view === 'list' ? <h1>协作任务</h1> :
      <button className="studio-back" onClick={() => setView('list')}><TaskMark kind="back"/>任务列表</button>)}
    <div className="task-scroll" key={view}><div className="task-content">
      {view === 'list' ? <>
        <AutomaticStart project={project} initialGoal={seed} onCreated={setView}/>
        <div className="task-library">
          <TaskList path={path} onSelect={setView} onCreate={() => setView('new')} onDemo={() => setView('preview-demo')}/>
        </div>
      </>
        : view === 'preview-demo' ? <PreviewDemo/>
        : view === 'new' ? <CreateTask project={project} path={path} initialGoal={seed} onCreated={setView}/>
        : <TaskDetail id={view} onSession={onSession} openTask={setView}/>}
    </div></div>
  </main>;
}
