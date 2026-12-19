import {useId, useState} from 'react';
import type {Competition} from '../server/competition-store';
import {issueMessage, laneStates} from './lane-state';
import {taskName} from './task-notices';
import type {Task} from './task-history';
import {Glyph} from './workspace-art';
import {methodAdvice} from './method-advice';
import {method, methods, workPlan, type WorkMode} from './work-plan';
import {splitPreview} from './manual-task';
import {manualModels, type ManualModels} from './manual-request';
import './task-flow.css';

export type {WorkMode} from './work-plan';

type Brief = Pick<Task,'title'|'goal'|'acceptance'|'baseCommit'>;

// 自动标题常取自需求的第一句。只省略边界明确的重复标题，展开后仍读原文。
function briefExcerpt(goal: string, title: string) {
  if (goal === title) return '';
  if (!title || !goal.startsWith(title)) return goal;
  const rest = goal.slice(title.length);
  const separator = /^[ \t]*[｜。！？\r\n]\s*/u.exec(rest);
  return separator ? rest.slice(separator[0].length) : goal;
}

export function TaskBrief({task, preparing}: {task: Brief; preparing: boolean}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const name = taskName(task);
  const {description, preview} = splitPreview(task.goal);
  const excerpt = preparing && !expanded ? briefExcerpt(description.trim(), name.trim()) : '';
  return <header className="task-brief">
    <div className="brief-title">
      <h2 title={task.title}>{name}</h2>
      <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
        {expanded ? '收起需求' : '查看完整需求'}<Glyph name="down"/>
      </button>
    </div>
    {excerpt && <p className="brief-excerpt">{excerpt}</p>}
    <div className="brief-details" id={id} hidden={!expanded} role="region" aria-label="完整需求" tabIndex={0}>
      <dl className="task-meta task-requirements">
        <dt>你的要求</dt><dd className="task-prose">{description}</dd>
        {preview && <><dt>电脑网页预览</dt><dd className="task-prose">
          <details><summary>{preview.label} · 查看附加要求</summary>{preview.text}</details>
        </dd></>}
        <dt>怎样算完成</dt><dd className="task-prose">{task.acceptance}</dd>
        <dt>原项目版本</dt><dd><code>{task.baseCommit}</code></dd>
      </dl>
    </div>
  </header>;
}

export function PrepareCopies({status, busy, disabled, approve, preset}: {
  status: Exclude<Task['status'],'ready'>; busy: boolean; disabled: boolean; approve: () => void;
  preset?: WorkMode;
}) {
  const waiting = busy || status === 'preparing';
  const problem = status === 'blocked' || status === 'interrupted';
  const id = useId();
  return <section className="copy-step" aria-label="准备项目副本" data-retry={problem && !waiting}>
    <div className="copy-symbol"><Glyph name="layers"/></div>
    <div className="copy-info">
      <h3 role="status">{waiting ? '正在准备两份项目副本…' : problem ? '上次没能准备好副本' : '先准备项目副本'}</h3>
      <div id={id}>
        <p className="copy-safety"><Glyph name="lock"/>创建副本不会改原文件，也不用 AI 额度。</p>
        <p>{preset ? <>已选{method(preset).name}。{preset === 'solo' && '会建两份副本，单人修改只用一份。'}副本准备好后，可以再改分工和模型，等你确认才会开始。</>
          : waiting ? '准备好后，你可以选一位或两位助手。'
          : '在本机建两份副本，单人修改只用一份。下一步会推荐模型，等你确认再开始。'}</p>
      </div>
    </div>
    {!waiting && <button type="button" className="primary" aria-describedby={id} disabled={disabled} onClick={approve}>
      {problem ? '重新准备副本' : '创建副本并选择模型'}<Glyph name="arrow"/>
    </button>}
  </section>;
}

type TaskKey = Pick<Task,'projectId'|'id'>;
const modeKey = (task: TaskKey) => 'agent-workspace.task.mode.' + JSON.stringify([task.projectId,task.id]);
const temporaryModes = new Map<string, string>();
const noRepair = ':no-repair';

// 保存或准备副本时一起记住型号和分工。之后改分工时保留原有搭配。
export function rememberChatMode(task: TaskKey, mode: WorkMode, compareRepair = true, choices?: ManualModels) {
  const key = modeKey(task);
  const choice = compareRepair ? mode : mode + noRepair;
  const models = manualModels(mode, choices);
  const saved = models ? {mode, models} : readTaskSetup(task)?.saved;
  const value = saved ? JSON.stringify({choice, saved}) : choice;
  try {
    sessionStorage.setItem(key, value);
    temporaryModes.delete(key);
  } catch { temporaryModes.set(key, value); }
}

export function readTaskSetup(task: TaskKey) {
  const key = modeKey(task);
  try {
    const raw = temporaryModes.get(key) ?? sessionStorage.getItem(key);
    const record = raw?.startsWith('{') ? JSON.parse(raw) : undefined;
    const value = record?.choice ?? raw;
    const mode = methods.find(item => value === item.mode || value === item.mode + noRepair)?.mode;
    const savedMode = methods.find(item => item.mode === record?.saved?.mode)?.mode;
    const models = savedMode && manualModels(savedMode, record.saved.models);
    return mode && {mode, compareRepair: value === mode,
      ...(savedMode && models && {saved:{mode:savedMode, models}})};
  } catch { return undefined; }
}

export function readChatMode(task: TaskKey) {
  return readTaskSetup(task)?.mode;
}

type Advice = ReturnType<typeof methodAdvice> & {preset?: boolean};
export function taskMethod(goal: string, preset?: WorkMode): Advice {
  if (preset) return {mode: preset, reason: method(preset).description, preset: true};
  return goal.trim() ? methodAdvice(goal) : {mode: 'pair', reason: ''};
}

export function MethodChoice({mode, choose, disabled, advice, canStartSolo, draft, reviewing, reset, compareRepair = true}: {
  mode: WorkMode; choose: (value: WorkMode) => void; disabled: boolean;
  advice: Advice; canStartSolo: boolean; draft?: boolean; reviewing?: boolean; reset?: () => void; compareRepair?: boolean;
}) {
  const id = useId();
  const changed = mode !== advice.mode;
  const selected = <strong>已选{method(mode).name}</strong>;
  const plan = workPlan(mode, compareRepair);
  const options = <div className="method-options" role="group" aria-label="选择协作方式" aria-describedby={id}>
      {methods.map(item => <button key={item.mode} type="button" disabled={disabled || (item.mode === 'solo' && !canStartSolo)}
        aria-pressed={mode === item.mode} onClick={() => choose(item.mode)}>
        <span className="method-title"><Glyph name={item.icon}/><strong>{item.name}</strong></span>
        <small><span className="method-fit">{item.fit}</span> {item.description}</small>
        <small className="method-cost">{workPlan(item.mode, compareRepair).cost}</small>
        <span className="method-mark" aria-hidden="true">{mode === item.mode && <Glyph name="check"/>}</span>
      </button>)}
    </div>;
  const summary = <p id={id} aria-live="polite">{advice.preset
    ? <>{selected}{changed ? '已改选，确认后才会开始。' : '确认前可以改选。'}</>
    : !advice.reason ? <>{(reset || !draft || changed) && selected}填写需求后会给出建议。</>
    : <>{(changed || reset) && selected}{(!reset || changed) && <strong>建议{method(advice.mode).name}</strong>}
      {changed || reset ? '会按你的选择继续。' : advice.reason}</>}</p>;
  if (draft) {
    const showPlan = !!(reset || changed || advice.reason);
    const unavailable = mode === 'solo' && !canStartSolo;
    const choices = <>{options}
      {reset && <button className="plan-reset" type="button" disabled={disabled} onClick={reset}>按需求自动安排</button>}
    </>;
    return <section className="task-method method-draft" aria-label="分工安排">
      <div className="plan-heading">
        <h3><Glyph name={showPlan ? method(mode).icon : 'tasks'}/>{reset ? '手动分工' : '自动安排'}</h3>
        {showPlan && <span>{plan.cost}</span>}
      </div>
      {summary}
      {reviewing && showPlan && <ol aria-label="计划步骤" className="plan-steps">
        {plan.steps.map((text,i) =>
          <li key={text}>{i > 0 && <Glyph name="next"/>}{text}</li>)}
      </ol>}
      {unavailable && <p role="status">当前还不能单人修改。可以手动选择其他分工，工作台不会自动换成双人。</p>}
      {reviewing ? <details className="plan-adjust">
        <summary>调整分工<Glyph name="down"/></summary>
        {choices}
      </details> : choices}
    </section>;
  }
  return <section className="task-method">
    <header><h3>这次怎么做？</h3>{summary}</header>
    {options}
    {!canStartSolo && <p role="status">当前还不能单人修改，请检查工作台是否已连接到新版服务。</p>}
  </section>;
}

// 启动、停止共用操作锁。只有点过停止或服务端已确认停止时才切换按钮文案。
export function StopExecution({label, disabled, cancelling, stop}: {
  label:string; disabled:boolean; cancelling:boolean; stop:() => Promise<void>;
}) {
  return <button type="button" className="stop" disabled={disabled || cancelling} onClick={stop}>
    {cancelling ? '正在停止…' : label}
  </button>;
}

// 网页和普通项目用同一份执行记录。只有整轮结束后，才把问题放到结果前面。
export function getUnfinishedPlans(taskId: string, competition: Competition) {
  if (!competition.finishedAt || competition.status === 'running' || competition.status === 'cancelling' ||
      (competition.fusion && !competition.fusion.finishedAt)) return;
  const lanes = laneStates(taskId, competition);
  const issues = lanes.filter(lane => lane.execution?.finishedAt && (lane.state === 'issue' || lane.state === 'stopped'));
  if (!issues.length) return;
  const changed = lanes.filter(lane => lane.state === 'done' && lane.execution?.files.length);
  return {issues, changed};
}

export function UnfinishedPlans({issues, changed, awaitingPreview, onInspect}: NonNullable<ReturnType<typeof getUnfinishedPlans>> & {
  awaitingPreview?:boolean; onInspect?:()=>void;
}) {
  const hasFiles = changed.length > 0 || issues.some(lane => lane.execution?.files.length);
  return <section className="unfinished-plans" aria-label="未完成的方案">
    {changed.map(({slot,execution}) => <div key={slot} className="unfinished-row recorded-changes">
      <strong>方案 {slot} 已完成</strong>
      <p>记录了 {execution?.files.length} 个文件的改动，可以先核对这一版。</p>
    </div>)}
    {issues.map(({slot, state, execution}) => <div key={slot} className="unfinished-row">
      <strong role="status">方案 {slot}{state === 'stopped' ? ' 已停止' : ' 没做完'}</strong>
      <p>{execution && state === 'issue' && issueMessage(execution)}{execution?.files.length
        ? '记录了 ' + execution.files.length + ' 个文件的改动，还要确认能不能用。'
        : '没有记录到文件改动。'}</p>
      {execution?.error && <details>
        <summary>查看方案 {slot} 的原因</summary>
        <p className="task-prose">{execution.error}</p>
      </details>}
    </div>)}
    <div className="unfinished-next">
      <p>{awaitingPreview ? '查看改动和执行记录不消耗额度。'
        : '方案 ' + issues.map(item => item.slot).join('、') + ' 不能从中断处继续。查看记录不消耗额度。需要重新执行时，请新建任务，助手会使用账号额度。'}</p>
      {onInspect && <button type="button" className="secondary" onClick={onInspect}>
        {hasFiles ? '查看文件改动' : '查看执行记录'}
      </button>}
    </div>
  </section>;
}
