import { useEffect, useReducer, useState, type ReactNode } from 'react';
import type { CandidateExecution, Competition } from '../server/competition-store';
import type { AutomaticStage, AutomaticStatus } from '../shared/automatic';
import type { WebVersions } from '../shared/web-versions';
import { ExecutionModel, executionDuration, timerRunning } from './comparison';
import { Glyph } from './workspace-art';
import { workflowLabel } from './candidates';
import { issueMessage, laneStates, type LaneState } from './lane-state';
import { executionActivity, executionTrail } from './execution-activity';
import { labels as iterationLabels } from './iteration-state';
import { stages } from './task-history';
import './task-progress.css';

type LiveProps = {
  status: AutomaticStatus; cancel: () => void; busy: boolean;
  taskId?: string; competition?: Competition | null; syncedAt?: number;
  stale?: boolean; unavailable?: boolean; retrying?: boolean; refresh?: () => void; optimization?: ReactNode;
};

const syncTime = new Intl.DateTimeFormat('zh-CN', {hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false});

// 以最近一次读回的时间为准。页面自己的计时器不能证明工作台仍在线，也不能证明助手已停下。
export function ProgressSync({syncedAt, activityAt}: {syncedAt?:number; activityAt?:string}) {
  if (!syncedAt || !Number.isFinite(new Date(syncedAt).getTime())) return null;
  const minutes = activityAt ? Math.floor((syncedAt - Date.parse(activityAt)) / 60000) : 0;
  return <div className="progress-sync">
    <span><Glyph name="time"/>最近同步 <time dateTime={new Date(syncedAt).toISOString()}>{syncTime.format(syncedAt)}</time></span>
    {minutes >= 2 && <span className="progress-wait">已有 {minutes} 分钟没收到新进展。部分操作结束后才会更新，不用重复提交。</span>}
  </div>;
}

function activity(execution: CandidateExecution, state: LaneState['state']) {
  if (execution.recoveredFrom) return '沿用原文件，未重新调用模型';
  if (state === 'stopping') return '正在等助手停下来';
  if (execution.finishedAt || execution.status === 'verifying') {
    return execution.files.length ? '改动了 ' + execution.files.length + ' 个文件' : '没有记录到文件改动';
  }
  if (state !== 'active') return '没有收到文件改动记录';
  if (execution.commands.length) return executionActivity(execution) ?? '已有操作记录';
  return execution.summary.trim() ? '助手发来了说明' : '等待助手发来进展';
}

export function Elapsed({execution, label}: {execution: Parameters<typeof executionDuration>[0]; label?: string}) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const active = timerRunning(execution);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return <span className="progress-time">{label ?? ('stage' in execution ? '总用时' : '用时')} {executionDuration(execution)}</span>;
}

export function ProgressGuide({state, children}: {
  state: 'working' | 'stopping' | 'next' | 'attention'; children: ReactNode;
}) {
  const word = {working:'暂时不用操作', stopping:'请稍等', next:'下一步', attention:'先看这里'}[state];
  return <div className="progress-guide" data-state={state}>
    <strong><Glyph name={state === 'attention' ? 'attention' : state === 'next' ? 'next' : 'time'}/>{word}</strong>
    <p>{children}</p>
  </div>;
}

// A/B/C 的操作没有服务端时间。已有记录时从本页首次看到该记录算起，不能用执行开始时间替代。
function LaneWait({execution, syncedAt}: {execution: CandidateExecution; syncedAt:number}) {
  const {summary,commands,startedAt} = execution;
  const empty = !commands.length && !summary.trim();
  const [last, setLast] = useState({summary, commands, at:syncedAt});
  // 最多保留 64 条，满额后新的记录会替换最早的记录，数量不再增加。
  const changed = summary !== last.summary || commands.length !== last.commands.length ||
    commands.some((item,i) => item.command !== last.commands[i].command || item.exitCode !== last.commands[i].exitCode);
  useEffect(() => {
    if (changed) setLast({summary,commands,at:syncedAt});
  }, [changed, summary, commands, syncedAt]);
  const minutes = Math.floor((syncedAt - (empty ? Date.parse(startedAt) : last.at)) / 60000);
  if (changed || !(minutes >= 2)) return null;
  return <p className="progress-wait">{empty ? '已等 ' + minutes + ' 分钟，还没收到第一条进展。'
    : '本页已有 ' + minutes + ' 分钟没看到这版的新进展。'}部分操作结束后才会更新。</p>;
}

function LaneCard({lane, syncedAt, recap}: {lane: LaneState; syncedAt?:number; recap?:boolean}) {
  const {slot, state, label, execution} = lane;
  const summary = execution && !execution.recoveredFrom && execution.summary.trim();
  const error = state === 'issue' && execution?.error?.trim();
  // 本轮还在执行，卡片只解释失败原因。重试建议等到整轮结束后再展示。
  const issue = state === 'issue' && execution ? issueMessage(execution) : '';
  // 生成期间只上报已结束的命令，最多保留最近 64 条。结束后以实际文件改动为准。
  const count = execution?.status === 'running' && !execution.finishedAt ? execution.commands.length : 0;
  const trail = execution && state !== 'stopping' ? executionTrail(execution) : [];
  // 单条活动在实时状态中已经有说明。结束后仍可回看顺序，不能把执行过测试当作测试通过。
  const showTrail = trail.length > 1 || (trail.length === 1 && !count);
  return <article className="live-lane" aria-label={'方案 ' + slot} data-slot={slot} data-state={state}>
    <div className="live-caption">
      <strong>{slot}</strong>
      <span className="live-state" role="status">{label}</span>
    </div>
    {execution && <>
      <ExecutionModel execution={execution}/>
      <div className="live-metrics">
        <span>{activity(execution, state)}</span>
        {!execution.recoveredFrom && <Elapsed execution={execution}/>}
      </div>
      {showTrail && <div className="lane-trail"><span>{count ? '操作顺序' : '操作回顾'}</span>
        <ol aria-label={slot + ' 的操作记录'}>{trail.map((action,i) =>
          <li key={i}>{i > 0 && <Glyph name="next"/>}{action}</li>)}</ol>
      </div>}
      {state === 'active' && execution.status === 'running' && syncedAt !== undefined &&
        <LaneWait execution={execution} syncedAt={syncedAt}/>}
      {issue && <p className="live-error" role="alert">{recap ? issue : issue.replace(/。.+$/, '。')}</p>}
      {!!(error || summary || count) && <details className="live-note">
        <summary>{error ? summary ? '查看原因和工作记录' : '查看原因' : '查看工作记录'}</summary>
        {error && <p className="task-prose">{error}</p>}
        {count > 0 && <p>{count === 64 ? '已记录最近 64 条命令' : '已记录 ' + count + ' 条命令'}</p>}
        {summary && <p className="task-prose"><strong>最近的模型说明</strong>{summary}</p>}
      </details>}
    </>}
  </article>;
}

function LaneCards({lanes, syncedAt, recap}: {lanes: LaneState[]; syncedAt?:number; recap?:boolean}) {
  return <div className="live-lanes" data-count={lanes.length}>
    {lanes.map(lane => <LaneCard lane={lane} key={lane.execution?.id ?? lane.slot} syncedAt={syncedAt} recap={recap}/>)}
  </div>;
}

const unfinished = (lane: LaneState) => lane.state === 'issue' || lane.state === 'stopped';

// 这里只回顾生成过程。验收、推荐和采用由各自的结果区根据当前文件另行判断。
export function GenerationRecap({taskId, competition}: {taskId:string; competition:Competition}) {
  if (!competition.finishedAt || competition.status === 'running' || competition.status === 'cancelling') return null;
  const lanes = laneStates(taskId, competition);
  if (lanes.some(lane => !lane.execution?.finishedAt || (lane.state !== 'done' && !unfinished(lane)))) return null;
  return <details className="generation-recap">
    <summary>
      {lanes.map(lane => <span key={lane.slot} data-state={lane.state}>
        {lane.slot} {lane.state === 'issue' ? '没做完' : lane.state === 'stopped' ? '已停止'
          : lane.execution?.recoveredFrom ? '已复核' : '已生成'}
      </span>)}
      <strong>查看生成记录<Glyph name="down"/></strong>
    </summary>
    <LaneCards lanes={lanes} recap/>
  </details>;
}

function pairUpdate(lanes: LaneState[]) {
  const pair = lanes.filter(item => item.slot !== 'C');
  const issues = pair.filter(unfinished);
  const checking = pair.filter(item => item.state === 'active' && item.execution?.status === 'verifying');
  const active = pair.find(item => item.state === 'active' && item.execution?.status === 'running');
  if (issues.length === 2) return '两版都没做完，正在整理记录';
  if (issues.length) return '方案 ' + issues[0].slot + ' 未完成，' +
    (active ? active.slot + ' 仍在制作' : checking.length ? '正在本机检查另一版' : '等待本轮结束');
  if (checking.length) return '正在本机检查方案 ' + checking.map(item => item.slot).join('、');
  const done = pair.filter(item => item.state === 'done');
  if (done.length === 2) return '两版已生成，正在更新进度';
  if (done.length === 1 && active) return '方案 ' + done[0].slot + ' 已生成，' + active.slot + ' 仍在制作';
}

export function ManualProgress({taskId, competition, unavailable, requestingStop, syncedAt, children}: {
  taskId: string; competition: Competition; unavailable?: boolean; requestingStop?: boolean; syncedAt?: number; children?: ReactNode;
}) {
  const lanes = unavailable ? [] : laneStates(taskId, competition);
  const stopping = competition.status === 'cancelling' || competition.fusion?.status === 'cancelling';
  const waitingForStop = requestingStop && !stopping;
  const verifying = competition.workflow === 'verifying' || competition.fusion?.status === 'verifying';
  // 独立验收沿用已经结束的执行编号，不会再发一条生成完成通知。
  const standalone = verifying && !!(competition.fusion ?? competition).finishedAt;
  const fixing = lanes.filter(item => item.state === 'active' && item.execution?.status === 'running' && competition.candidates.some(c =>
    c.slot === item.slot && c.kind === 'implementation' && c.executions.length === 2 &&
    !c.executions[1].recoveredFrom && c.executions[1].id === item.execution?.id));
  const failed = lanes.filter(unfinished);
  const repairing = competition.workflow === 'implementing' && fixing.length > 0;
  const repairNames = fixing.map(item => item.slot).join('、');
  const title = waitingForStop ? '正在请求停止本次协作'
    : unavailable ? '暂时无法更新执行进度'
    : stopping ? '正在停止本次协作'
    : verifying ? '正在本机检查各版结果'
    : repairing && failed.length ? '方案 ' + failed[0].slot + ' 未完成，' + repairNames + ' 正在修复'
    : repairing ? '正在修复方案 ' + repairNames
    : competition.workflow === 'implementing' ? pairUpdate(lanes) ?? 'AI 正在分别制作两个方案'
    : competition.workflow === 'fusing' ? '正在把两版的优点合在一起' : workflowLabel(competition);
  const hint = stopping ? '已生成的文件会保留。等工作台停下来，再查看已有的结果。'
    : verifying ? '本机检查结束后，这里会显示结果。'
    : repairing ? '这是最后一轮。改完会再检查一次，然后可以查看已保存的结果。'
    : failed.length ? '本轮结束后，可以查看没做完的原因和已经保存的改动。'
    : competition.workflow === 'fusing' ? '完成后可以对照 A、B 和融合版 C，再决定用哪版。'
    : '两位助手各改一份副本。等本轮结束，再对照结果。';
  return <section className="studio-progress" aria-label="执行进度">
    <div className="live-heading"><h3 role="status">{title}</h3>{children}</div>
    {waitingForStop ? <StopPending/>
    : unavailable ? <p className="live-hint" role="status">重新读取成功后会自动更新，暂时无法确认助手的状态。</p> : <>
      {!stopping && <ProgressSync syncedAt={syncedAt}/>}
      <ProgressGuide state={stopping ? 'stopping' : 'working'}>{hint}</ProgressGuide>
      <LaneCards lanes={lanes} syncedAt={stopping ? undefined : syncedAt}/>
      {!stopping && !standalone && <p className="live-return">保留这个标签页，完成后可从右上角的通知回来查看。工作台不会自动改动原项目。</p>}
    </>}
  </section>;
}

export function StopPending() {
  return <ProgressGuide state="stopping">正在等工作台确认。已经改过的文件会留在副本里。</ProgressGuide>;
}

// 自动优化只有首次未采纳的推荐方案能进入，不能把手动修改记录归到这次协作。
export function OptimizationLine({versions}: {versions: WebVersions}) {
  const item = versions.iterations.at(-1);
  if (versions.adopted || versions.iterations.length !== 1 || !item || !['A', 'B', 'C'].includes(item.baseId)
    || item.baseId !== versions.proposed) return null;
  return <div className="live-optimization">
    <strong>基于方案 {item.baseId} · {iterationLabels[item.status]}</strong>
    <span>{item.model || 'CLI 默认模型'}{item.reasoningEffort && ' · ' + item.reasoningEffort}</span>
    <Elapsed execution={item}/>
  </div>;
}

function nextAction({stage, pipeline, resuming}: AutomaticStatus, issue: boolean) {
  if (stage === 'stopping') return '正在等待本次执行退出，已生成的文件会保留。';
  if (issue && stage === 'implementing') return '这轮会跳过自动检查和点评。结束后，可以查看未完成的原因和已有成果。';
  if (issue && stage === 'repairing') return '这轮不会再次修复或自动点评。结束后可以查看原版和已保存的改动。';
  if (issue) return '本轮结束后，可以查看未完成的原因和已有成果。';
  if (stage === 'preparing') return '准备好两个独立工作区后，A 和 B 会分别制作网页。';
  if (stage === 'implementing') return '两版生成后，工作台会在本机检查页面并试用控件。';
  if (stage === 'repairing') return '只修复出错的版本，之后重新检查两版。';
  if (stage === 'checking' && resuming === 'fusion') return '本机复核通过后，AI 会直接比较现有三版。';
  if (stage === 'checking' || stage === 'rechecking') return '检查通过后，AI 会根据代码和操作结果给出建议。';
  if (stage === 'advising' && pipeline) return '如果两版都通过检查，将结合各自的优点制作方案 C。';
  if (stage === 'fusing') return '融合完成后，工作台会复查三版，再由 AI 给出推荐。';
  if (stage === 'recommending') return '推荐版有排版问题时，会再优化一次。否则直接展示三版。';
  if (stage === 'optimizing') return '优化后会再检查一遍页面效果，原版也会保留。';
  return 'AI 会给出选版建议，最后由你决定用哪版。';
}

// repairSlots 是需要修复的清单。每版是否已写完，要看对应的修复记录。
function repairUpdate(lanes: LaneState[], slots: string[]) {
  // 只收到任务阶段时仍能说明本轮要修哪一版，不能据此宣称已经完成。
  const planned = ['A','B'].filter(slot => slots.includes(slot));
  if (!lanes.length && planned.length) return '正在修复方案 ' + planned.join('、');
  const targets = lanes.filter(lane => planned.includes(lane.slot));
  const names = (state:LaneState['state']) => targets.filter(item => item.state === state).map(item => item.slot).join('、');
  const active = names('active');
  const finished = names('done');
  if (active) return finished ? '方案 ' + finished + ' 的修复版已生成，' + active + ' 仍在修复'
    : '正在修复方案 ' + active;
  const waiting = names('waiting');
  if (waiting) return '准备修复方案 ' + waiting;
  return finished ? '修复版已生成，正在更新进度' : '正在同步修复进度';
}

export function AutomaticProgress({status, cancel, busy, taskId, competition, stale, unavailable, retrying = true, refresh, optimization, syncedAt}: LiveProps) {
  const {stage, repairSlots, pipeline} = status;
  const repairing = stage === 'repairing' || stage === 'rechecking';
  const order: AutomaticStage[] = status.resuming ? ['checking'] : ['preparing', 'implementing', 'checking'];
  if (repairing || repairSlots?.length) order.push('repairing', 'rechecking');
  const fromFusion = status.resuming === 'fusion';
  if (!fromFusion) order.push('advising');
  if (pipeline || stage === 'fusing' || stage === 'recommending' || stage === 'optimizing') {
    if (!fromFusion) order.push('fusing');
    order.push('recommending', 'optimizing');
  }
  const current = order.findIndex(step => step === stage);
  const lanes = taskId && !stale && !unavailable ? laneStates(taskId, competition, status) : [];
  const failed = lanes.filter(unfinished);
  const issue = failed.length > 0;
  // 只有本次执行失败才截断后续步骤。续跑时的旧超时由 laneStates 隔离。
  const blocked = issue && (stage === 'implementing' || stage === 'repairing' || stage === 'fusing');
  const visibleSteps = blocked ? order.slice(0,current + 1) : order;
  const requestingStop = busy && current >= 0;
  const live = !stale && !unavailable && current >= 0 && !requestingStop;
  const checkingFusion = stage === 'fusing' && lanes.some(lane => lane.slot === 'C' && lane.execution?.status === 'verifying');
  const failedSlots = failed.map(item => item.slot).join('、');
  const stillRepairing = lanes.find(item => item.state === 'active' && repairSlots?.includes(item.slot));
  // repairSlots 只标记哪些方案被修改，复验时工作台会重新核对两版。
  const title = stage === 'repairing' && issue ? '方案 ' + failedSlots + ' 修复未完成，' +
      (stillRepairing ? stillRepairing.slot + ' 仍在修复' : '正在整理记录')
    : stage === 'fusing' && issue ? '方案 ' + failedSlots + ' 融合未完成，正在整理记录'
    : stage === 'rechecking' ? '正在复验方案 A、B'
    : stage === 'repairing' && repairSlots?.length ? repairUpdate(lanes, repairSlots)
    : stage === 'implementing' ? pairUpdate(lanes) ?? '正在制作两版网页'
    : stage === 'advising' ? 'AI 正在比较两版代码'
    : stage === 'recommending' ? '正在检查电脑首屏排版，比较三版效果'
    : stage === 'optimizing' ? '正在优化推荐版并复查效果'
    : checkingFusion ? '正在复查融合后的三版网页'
    : stage === 'fusing' ? '正在把两版的优点合在一起'
    : '正在' + stages[stage];
  const phases = [
    {name: '制作网页', steps: ['preparing', 'implementing']},
    {name: stage === 'repairing' ? '修复问题' : stage === 'rechecking' ? '复验两版' : '本机检查',
      steps: ['checking', 'repairing', 'rechecking']},
    {name: checkingFusion ? '复查三版' : stage === 'fusing' ? '融合方案 C' : '比较方案',
      steps: ['advising', 'fusing', 'recommending']},
    {name: '按需优化', steps: ['optimizing']},
  ].filter(phase => visibleSteps.some(step => phase.steps.includes(step)));
  const phaseIndex = phases.findIndex(phase => phase.steps.includes(stage));
  return <section className="studio-progress" aria-label="自动协作进度">
    {status.resuming && <strong className="studio-return">从现有{fromFusion ? '三版' : ' A、B '}继续 · 不重新生成</strong>}
    <div className="live-heading">
      <h3 role="status">{requestingStop ? '正在请求停止自动协作' : stale ? '上次进度 · ' + stages[stage] : current < 0 ? '正在停止自动协作'
        : unavailable ? retrying ? '正在重新读取各版进度' : '暂时无法读取各版进度' : title}</h3>
      <button type="button" className="secondary" disabled={busy || current < 0} onClick={cancel}>{requestingStop ? '正在停止…' : '停止自动协作'}</button>
    </div>
    {live && <ProgressSync syncedAt={syncedAt}/>}
    {live && <ol className="progress-route" aria-label="当前进度">
      {phases.map(({name}, i) =>
        <li key={name} data-done={i < phaseIndex || undefined} aria-current={i === phaseIndex ? 'step' : undefined}>{name}
          {i === phaseIndex && <span className="progress-current" aria-hidden="true">当前</span>}
        </li>)}
      {blocked && <li className="progress-skipped">后续步骤将跳过</li>}
    </ol>}
    {!requestingStop && !stale && !unavailable && <ProgressGuide state={stage === 'stopping' ? 'stopping' : 'working'}>
      {checkingFusion ? '复查通过后，AI 会比较三版并给出选版建议。' : nextAction(status, issue)}
    </ProgressGuide>}
    {requestingStop ? <StopPending/>
      : stale ? <p className="live-hint">恢复连接并重新读取任务后，进度会自动更新。</p>
      : unavailable ? <div className="warning" role="alert">各版进度暂时无法更新。{retrying ? '工作台会自动重试读取，不会重新启动助手。' : '请核对这条任务是否仍可访问。'}
        {refresh && <button type="button" onClick={refresh}>重新读取</button>}</div>
      : !!lanes.length && <LaneCards lanes={lanes} syncedAt={live ? syncedAt : undefined}/>}
    {live && stage === 'optimizing' && optimization}
    {live && <p className="live-return">保留这个标签页，完成后可从右上角的通知回来查看。工作台不会自动采纳或合并。</p>}
    {live && <details className="stage-details">
      <summary>查看执行步骤</summary>
      <ol className="automatic-steps">{visibleSteps.map((step, i) =>
        <li key={step} data-current={step === stage || undefined}>
          <span>{i < current ? '✓' : i + 1}</span>{step === 'optimizing' && i > current ? '按需优化' : stages[step]}
        </li>)}</ol>
    </details>}
  </section>;
}
