import { useContext, useEffect, useRef, useState } from 'react';
import type { AgentSelection } from '../shared/agents';
import { automaticAssignments, type AutomaticAssignments } from '../shared/automatic-plan';
import { AgentContext, AgentPicker, configuredModel, ModelHint, modelLabel, useAssignment } from './agents';
import { api, type Project } from './api';
import { TaskMonitor } from './use-task-notices';
import { QueueContext, QueueShortcut } from './queue-workspace';
import { callLimits, pendingItem, queueCalls } from './task-queue';
import { queueBinding } from './queue-api';
import { useProjectReady } from './project-ready';
import './automatic-start.css';

type Attempt = { requestId: string; input: string };
type Draft = { goal: string; assignments?: AutomaticAssignments; attempt?: Attempt };
type StartProps = { project: Project; initialGoal?: string; onCreated: (taskId: string) => void };

const goalLimit = 10000;
const {base: baseCalls, ...extraCalls} = callLimits;

const examples = [
  {title: '阅读清单', icon: 'book', goal: '做一个周末阅读清单，能添加书名、标记已读，按阅读状态筛选，并显示总阅读进度。支持按回车键添加书名。'},
  {title: '学习计划', icon: 'calendar', goal: '设计一个今日学习计划页，展示三项示例任务。可以新增、勾选和删除任务，突出下一项，完成后更新进度。'},
  {title: '灵感画廊', icon: 'gallery', goal: '设计一个灵感画廊，用几何图形和配色展示六张原创海报。能按风格筛选，点开海报看详情，还能收藏喜欢的作品。'},
] as const;

const symbols = {
  book: 'M12 6Q7 3 2.5 5v14q4.5-2 9.5 1 5-3 9.5-1V5Q17 3 12 6v14',
  calendar: 'M6 5h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V8q0-3 3-3ZM8 3v4m8-4v4M3 10h18m-12 5 2 2 4-4',
  gallery: 'M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3Zm-3 14 5-5 4 4 5-6 4 5M9 8a1 1 0 1 0 0 .1Z',
  settings: 'M3 7h3m6 0h9M3 17h9m6 0h3M6 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0Zm6 10a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z',
  down: 'M6 9l6 6 6-6',
  shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM8.5 12l2.5 2.5 5-5',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
};

function Icon({name}: {name: keyof typeof symbols}) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={symbols[name]}/>
  </svg>;
}

function PageSketch() {
  return <svg className="automatic-sketch" aria-hidden="true" viewBox="0 0 168 88" fill="none"
    stroke="#275745" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <ellipse cx="85" cy="78" rx="59" ry="5" fill="#e5ebe4" stroke="none"/>
    <g transform="rotate(9 108 41)">
      <rect x="70" y="11" width="72" height="55" rx="6" fill="#ffebd9"/>
      <path d="M71 23h70m-25-6h17"/>
      <circle cx="119" cy="37" r="7" fill="#f4a16b" stroke="none"/>
      <path d="M98 54q15-19 28 0m-23 5h27"/>
    </g>
    <g transform="rotate(-7 61 46)">
      <rect x="24" y="20" width="79" height="56" rx="6" fill="#84baa1"/>
      <rect x="21" y="16" width="79" height="56" rx="6" fill="#fffef9"/>
      <path d="M22 29h77"/>
      <path d="M29 22.5h.1m5 0h.1m5 0h.1" strokeWidth="2.6"/>
      <rect x="30" y="37" width="26" height="25" rx="3" fill="#c4e5d1" stroke="none"/>
      <path d="M30 57l8-9 6 6 5-4 7 7v2q0 3-3 3H33q-3 0-3-3Z" fill="#408669" stroke="none"/>
      <circle cx="48" cy="44" r="3" fill="#eb8047" stroke="none"/>
      <path d="M64 39h26m-26 7h19"/>
      <rect x="64" y="54" width="15" height="6" rx="3" fill="#17624d" stroke="none"/>
    </g>
    <path d="m93 50 24 10-10 3-4 11Z" fill="#eb8047" stroke="#fff" strokeWidth="5"/>
    <path d="m93 50 24 10-10 3-4 11Z" fill="#eb8047"/>
    <path d="M145 3q1 9 10 11-9 1-10 10-2-9-10-10 8-2 10-11Z" fill="#f9aa6b" stroke="#ad5b2e" strokeWidth="1.3"/>
    <path d="m16 19-5-4m12-2-2-6M13 27l-6-1m142 28h10m-5-5v10"/>
  </svg>;
}

function validSelection(value?: AgentSelection) {
  return typeof value?.agentId === 'string' && (value.model === undefined || typeof value.model === 'string')
    && (value.reasoningEffort === undefined || typeof value.reasoningEffort === 'string');
}

function readDraft(key: string): Draft {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof draft?.goal === 'string' && validSelection(draft.assignments?.A) && validSelection(draft.assignments?.B)) {
      return draft;
    }
  } catch { /* 存储不可用或草稿损坏时仍可新建任务。 */ }
  return {goal: ''};
}

function saveDraft(key: string, draft?: Draft) {
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch { /* 当前页面仍持有草稿和重试编号。 */ }
}

function attemptInput(goal: string, assignments: AutomaticAssignments) {
  const fields = (value: AgentSelection) => [value.agentId, value.model, value.reasoningEffort];
  return JSON.stringify([goal.trim(), fields(assignments.A), fields(assignments.B)]);
}

// 额外授权不参与编号计算。若回执丢失，改变勾选再提交也只找回原任务，不能追加授权或重复计费。
export function automaticAttempt(goal: string, assignments: AutomaticAssignments, previous?: Attempt): Attempt {
  const input = attemptInput(goal, assignments);
  if (previous?.input === input && typeof previous.requestId === 'string') return previous;
  return {input, requestId: crypto.randomUUID()};
}

export function AutomaticScope({pipeline, repair}: {pipeline: boolean; repair: boolean}) {
  const limit = queueCalls({pipeline, repair});
  return <details id="automatic-consent">
    <summary>
      <Icon name="shield"/>
      <strong aria-live="polite">最多 {limit} 次模型调用</strong>
      <span className="automatic-quota">使用本机账号配额</span>
      <span>发送范围与权限 <Icon name="down"/></span>
    </summary>
    <div className="automatic-scope">
      <p>请添加整个项目文件夹（Git 仓库根目录）。当前分支至少要保存过一个版本，所有改动都要先提交。</p>
      <p>{pipeline ? '最多 4 个独立 Git 工作区，不改动原项目。' : '创建两个独立的 Git 工作区，工作台不会合并或写入原项目。'}</p>
      {pipeline ? <>
        <p>A、B 各做一版，默认模型只读比较。B 的模型融合出 C，默认模型再比较三版。推荐版有排版问题时，B 的模型另做一次优化，在本机复查。</p>
        <p>向模型发送需求、检查标准、文本改动、预览源码、操作摘要、点评、电脑首屏排版统计与修改建议。请勿输入敏感信息。</p>
        <p>不发送截图，不自动重试、采纳或合并。可随时停止。</p>
      </> : <>
        <p>A、B 各做一版网页，在本机检查能否显示并试用按钮和表单。</p>
        <p>默认模型最多再做一次只读比较。会向模型发送需求、检查标准和两版文本改动，以及操作类型、编号和结果。请勿输入敏感信息。</p>
      </>}
      <p id="automatic-repair-note">「出错时自动修复并复验」{repair ? '已开启' : '已关闭'}。开启后，若 A 或 B 无法显示、操作报错或页面变空，先保留原版快照，再由原模型在出错的工作区各修一次。最多额外调用 {extraCalls.repair} 次模型{repair && '，已计入上限'}。</p>
    </div>
  </details>;
}

// 会话草稿仅在用户点击「带入草稿」后传入。已有协作草稿时，先保留原文，等用户决定是否追加。
export function appendGoal(current: string, incoming: string) {
  if (!incoming.trim() || current.trim() === incoming.trim() || current.trimEnd().endsWith('\n' + incoming.trimEnd())) return current;
  return current.trim() ? current + '\n' + incoming : incoming;
}

function modelName({agent, value}: ReturnType<typeof useAssignment>) {
  if (!agent) return '不可用';
  return value.model ?? agent.defaultModel?.model ?? agent.name + ' 默认';
}

export function AutomaticStart({project, initialGoal, onCreated}: StartProps) {
  const monitor = useContext(TaskMonitor);
  const queue = useContext(QueueContext);
  const directory = useContext(AgentContext);
  const reviewer = directory?.agents.find(item => item.id === directory.defaultAgentId);
  const plan = directory && automaticAssignments(directory.agents, directory.defaultAgentId);
  const key = 'agent-workspace.task.' + project.id + '.automatic';
  const [draft] = useState(() => readDraft(key));
  const [incoming, setIncoming] = useState(() => initialGoal?.trim() ? initialGoal : '');
  const [goal, setGoal] = useState(() => draft.goal.trim() ? draft.goal : incoming || draft.goal);
  const combinedGoal = appendGoal(goal, incoming);
  const pending = combinedGoal !== goal;
  const field = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const validGoal = !pending && !!goal.trim() && goal.length <= goalLimit;
  // 只有主动带入、且与已有草稿一致的会话文字才直达确认页。恢复草稿仍先显示编辑器。
  const [reviewing, setReviewing] = useState(() => validGoal && !!incoming && goal.trim() === incoming.trim());
  // 仅本次表单可以授权额外调用，恢复草稿时需要重新勾选。
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [confirmPipeline, setConfirmPipeline] = useState(false);
  const first = useAssignment(draft.assignments?.A ?? plan?.A);
  const second = useAssignment(draft.assignments?.B ?? plan?.B);
  const [attempt, setAttempt] = useState(draft.attempt);
  const locked = useRef(false);
  const mounted = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const preparation = useProjectReady(project, reviewing);
  const ready = reviewing && validGoal && plan && first.allowed && second.allowed && preparation.ready;
  const assignments = {A: first.value, B: second.value};
  const retrying = attempt && attempt.input === attemptInput(goal, assignments);
  const blocked = queue && (queue.state.mode === 'running' || pendingItem(queue.state)?.status === 'uncertain');

  function enqueue() {
    if (!queue || !ready || !directory || !reviewer || blocked || retrying || locked.current) return;
    const binding = queueBinding({...directory, projects: [project]}, project.id, assignments);
    if (!binding) { setError('项目或模型不可用，请重新检查协作计划。'); return; }
    const added = queue.runner.add({
      id: crypto.randomUUID(), status: 'waiting', goal: goal.trim(), projectId: project.id, assignments,
      modelA: modelLabel(first), modelB: modelLabel(second), reviewer: reviewer.name + ' ' + configuredModel(reviewer),
      binding, repair: confirmRepair, pipeline: confirmPipeline,
    });
    if (!added) { setError('队列状态已变化，请打开队列查看。'); return; }
    saveDraft(key);
    setAttempt(undefined);
    setIncoming('');
    setGoal('');
    revise();
    requestAnimationFrame(() => field.current?.scrollIntoView({block: 'center'}));
  }

  function showPlan() {
    if (!validGoal || locked.current) return;
    setReviewing(true);
    requestAnimationFrame(() => {
      heading.current?.focus({preventScroll: true});
      heading.current?.scrollIntoView({block: 'start'});
    });
  }

  function revise() {
    if (locked.current) return;
    setReviewing(false);
    setConfirmPipeline(false);
    setConfirmRepair(false);
    setError('');
    requestAnimationFrame(() => field.current?.focus());
  }

  function editGoal(value: string) {
    if (incoming && !pending) setIncoming('');
    setGoal(value);
    setError('');
  }

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    saveDraft(key, goal ? {goal, assignments: {A: first.value, B: second.value}, attempt} : undefined);
  }, [key, goal, first.value, second.value, attempt]);

  async function start() {
    if (!ready || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const next = automaticAttempt(goal, assignments, attempt);
      setAttempt(next);
      saveDraft(key, {goal, assignments, attempt: next});
      const result = await api<{taskId: string}>(`/projects/${encodeURIComponent(project.id)}/automatic`, {
        requestId: next.requestId, goal: goal.trim(), assignments,
        confirmWorkspaces: true, confirmWrite: true, confirmCheck: true, confirmAdvice: true, confirmRepair,
        ...(confirmPipeline && {confirmPipeline: true}),
      });
      if (!result?.taskId) throw new Error('未收到任务编号，已保留需求，请重试。');
      monitor?.discover(result.taskId, project.id);
      // 切走项目后，旧请求不能清除新草稿或把用户带回旧项目。
      if (!mounted.current) return;
      setAttempt(undefined);
      saveDraft(key);
      setIncoming('');
      setGoal('');
      onCreated(result.taskId);
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : '启动失败，已保留需求，请重试。');
        preparation.refresh();
      }
    } finally {
      locked.current = false;
      if (mounted.current) {
        setConfirmRepair(false);
        setConfirmPipeline(false);
        setBusy(false);
      }
    }
  }

  const models = <>
    <span><b>A</b>{modelName(first)}</span>
    <span><b>B</b>{modelName(second)}</span>
  </>;
  const unavailable = !plan && <p className="warning" role="alert">请检查本机配置。做网页的助手需要能写文件，负责比较的默认助手需要能只读查看文件。两者都要能随时停止。</p>;

  if (!reviewing) return <form className="task-form automatic-start" aria-label="自动协作" onSubmit={event => {
    event.preventDefault();
    showPlan();
  }}>
    <div className="automatic-heading">
      <div>
        <h2><label htmlFor="automatic-goal">你想做一个什么样的网页？</label></h2>
        <p id="automatic-checks">两位助手各做一版，工作台试用后由 AI 推荐。想改已有程序，点下方的「修改项目」。</p>
      </div>
      <PageSketch/>
    </div>
    {queue && queue.state.items.length > 0 && <div className="queue-strip">
      <div role="status">{queue.state.mode === 'draft' ? '已加入队列，尚未启动。可继续添加需求。' :
        queue.state.mode === 'running' ? '正在依次执行，完成后会汇总通知。' :
        queue.state.mode === 'paused' ? '后续任务已暂停，请查看队列。' : '上次排队已结束，可查看各项结果。'}</div>
      <QueueShortcut/>
    </div>}
    {incoming && (pending ? <div className="automatic-draft">
      <p>这里已有一份草稿。要把聊天里的文字加到末尾吗？忽略也会保留原对话。</p>
      <details><summary>查看带入的文字</summary><p className="task-prose">{incoming}</p></details>
      <button type="button" disabled={busy || combinedGoal.length > goalLimit} onClick={() => {
        editGoal(combinedGoal);
        field.current?.focus();
      }}>追加到需求末尾</button>
      <button type="button" disabled={busy} onClick={() => setIncoming('')}>忽略</button>
      {combinedGoal.length > goalLimit && <p className="warning" role="alert">追加后将超过 {goalLimit} 字，请先精简需求或会话草稿。</p>}
    </div> : <p className="automatic-draft" role="status">已带入会话草稿，确认后才会发送。</p>)}
    {goal.length > goalLimit && <p className="warning" role="alert">需求超过 {goalLimit} 字，已保留全文。请精简后再开始。</p>}
    <div className="automatic-composer">
      <textarea ref={field} id="automatic-goal" rows={3} maxLength={goalLimit} required disabled={busy}
        aria-describedby="automatic-checks automatic-local"
        onKeyDown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            showPlan();
          }
        }}
          placeholder="例如，做一个读书计划页，能添加书名、勾选进度、筛选未读书目。"
        value={goal} onChange={event => editGoal(event.target.value)}/>
      <div className="automatic-examples">
        {!goal.trim() ? <>
          <span>填入示例</span>
          {examples.map(example =>
            <button type="button" key={example.icon} disabled={busy} title={example.goal} onClick={() => {
              editGoal(example.goal);
              field.current?.focus();
            }}><Icon name={example.icon}/>{example.title}</button>
          )}
        </> : <details className="automatic-reference">
          <summary><Icon name="book"/>查看示例 <Icon name="down"/></summary>
          {examples.map(example => <p key={example.icon}><strong>{example.title}</strong>{example.goal}</p>)}
        </details>}
        <span className="automatic-count">{goal.length} / {goalLimit}</span>
      </div>
      <div className="automatic-next">
        {plan && <div className="automatic-team" aria-label="制作网页的模型">{models}</div>}
        <button type="submit" className="primary" disabled={!validGoal} aria-describedby="automatic-local"
          aria-keyshortcuts="Control+Enter Meta+Enter">查看协作计划<Icon name="arrow"/></button>
      </div>
    </div>
    <div className="queue-guide">
      <p id="automatic-local"><Icon name="shield"/>查看计划不调用模型。确认后默认最多调用 {baseCalls} 次，会使用你的账号额度。请勿输入敏感信息。</p>
      {queue && !queue.state.items.length && <QueueShortcut/>}
    </div>
    {unavailable}
  </form>;

  // 确认区不使用 form。只有点下最终按钮才发起请求，输入框快捷键止于查看计划。
  return <section className="task-form automatic-start automatic-review" aria-label="确认网页协作">
    <div className="automatic-plan-title">
      <h2 ref={heading} tabIndex={-1}>确认协作计划</h2>
      <span>{project.name}</span>
    </div>
    <div className="automatic-brief">
      <p className="task-prose">{goal.trim()}</p>
      <button type="button" disabled={busy || preparation.busy} onClick={revise}>修改需求</button>
    </div>
    {incoming && <p className="quiet">已带入会话草稿，确认后才会发送。</p>}
    {preparation.panel}
    {unavailable}
    <ol className="automatic-flow" aria-label="执行步骤">
      <li>
        <div>
          <h3>分头制作两版网页</h3>
          {plan && <details className="automatic-models">
            <summary>
              {models}
              <span className="automatic-settings"><Icon name="settings"/>调整模型<Icon name="down"/></span>
            </summary>
            <div className="automatic-pickers">
              <div className="worktree-grid agent-pair">
                <AgentPicker slot="A" selection={first} busy={busy}/>
                <AgentPicker slot="B" selection={second} busy={busy}/>
              </div>
              <ModelHint/>
            </div>
          </details>}
        </div>
      </li>
      <li>
        <div>
          <h3>在本机试用</h3>
          <p>自动检查页面能否显示，每版最多试用 3 个地方，比如按钮和输入框。{confirmRepair && '遇到报错或空白页，先保留原版，再各修一次并重新检查。'}</p>
        </div>
      </li>
      <li>
        <div>
          <h3>AI 比较两版，给出建议</h3>
          <p>{reviewer ? reviewer.name + ' ' + configuredModel(reviewer) : '默认模型'} 会看代码和操作结果，说明哪版更合适。只提建议，不改文件，不发送截图。</p>
        </div>
      </li>
      {confirmPipeline && <li>
        <div>
          <h3>把两版的优点放到第三版里</h3>
          <p>B 做出第三版后，默认模型会参考电脑上打开网页时的排版，比较三版并给出建议。推荐的版本若有排版问题，B 会再改一次。</p>
        </div>
      </li>}
    </ol>
    {plan && (!first.allowed || !second.allowed) && <p className="warning" role="alert">上次选择的模型已不可用，请展开「调整模型」重新选择。</p>}
    <div className="automatic-actions">
      <div className="automatic-options">
        <label className="automatic-option">
          <input id="automatic-pipeline" type="checkbox" autoComplete="off" checked={confirmPipeline} disabled={busy || !plan}
            aria-labelledby="automatic-pipeline-label" aria-describedby="automatic-pipeline-note" onChange={event => setConfirmPipeline(event.target.checked)}/>
          <span id="automatic-pipeline-label">完整协作<small>最多增加 {extraCalls.pipeline} 次调用</small></span>
          <small id="automatic-pipeline-note">再做第三版，从三版中推荐一版，必要时再改排版</small>
        </label>
        <label className="automatic-option">
          <input id="automatic-repair" type="checkbox" autoComplete="off" checked={confirmRepair} disabled={busy || !plan}
            aria-labelledby="automatic-repair-label" aria-describedby="automatic-repair-note" onChange={event => setConfirmRepair(event.target.checked)}/>
          <span id="automatic-repair-label">出错时自动修复<small>最多增加 {extraCalls.repair} 次调用</small></span>
          <small>每版最多修一次，修完再检查</small>
        </label>
      </div>
      <div className="automatic-permissions">
        <p id="automatic-privacy">需求和代码改动会发送给模型，请勿输入敏感信息。{confirmPipeline && '还会发送网页预览的源代码、点评和排版统计。'}AI 只改副本，原项目保持原样。最后由你决定用哪版。</p>
        {!preparation.ready && <p>如果上方提示保存项目，请先按提示保存当前版本。</p>}
      </div>
      {retrying && !busy && <p className="quiet">若上次已创建任务，用同一需求和模型重试只会打开原任务，完整协作和修复选项仍按首次确认执行。</p>}
      {error && <p className="warning" role="alert">{error}</p>}
      {queue && !retrying && <div className="queue-plan-note">
        {blocked ? <>请先处理当前队列，再添加新需求。<QueueShortcut/></>
          : <>加入队列只保存本项计划，确认启动队列后才会发送。{queue.state.mode === 'done' && '新队列会替换上轮列表，已有结果仍保留在项目任务中。'}</>}
      </div>}
      <AutomaticScope pipeline={confirmPipeline} repair={confirmRepair}/>
      <div className="queue-plan-actions">
      {queue && !blocked && !retrying && <button type="button" className="secondary queue-add"
        disabled={busy || !ready} onClick={enqueue}><Icon name="calendar"/>加入队列</button>}
      <button type="button" className="primary" onClick={() => void start()} aria-describedby={confirmRepair ? 'automatic-privacy automatic-consent automatic-repair-note' : 'automatic-privacy automatic-consent'}
        disabled={busy || !ready}>{busy ? '正在启动…' : confirmPipeline ? '确认并开始完整协作' : '确认并开始'}<Icon name="arrow"/></button>
      </div>
    </div>
  </section>;
}
