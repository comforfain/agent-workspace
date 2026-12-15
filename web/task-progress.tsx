import { useEffect, useReducer, type ReactNode } from 'react';
import type { CandidateExecution, Competition } from '../server/competition-store';
import type { AutomaticStage, AutomaticStatus } from '../shared/automatic';
import type { WebVersions } from '../shared/web-versions';
import { ExecutionModel, executionDuration } from './comparison';
import { laneInProgress } from './fusion';
import { workflowLabel } from './candidates';
import { laneStates, type LaneState } from './lane-state';
import { labels as iterationLabels } from './iteration-state';
import './task-progress.css';

export const stages: Record<AutomaticStage, string> = {
  preparing: '准备工作区', implementing: '制作两版网页', checking: '检查页面',
  repairing: '修复问题', rechecking: '复验页面', advising: 'AI 比较代码',
  fusing: '融合方案 C', recommending: '比较三版', optimizing: '优化推荐版',
  stopping: '正在停止', complete: '查看网页效果', attention: '需要查看', cancelled: '已停止',
};

type LiveProps = {
  status: AutomaticStatus; cancel: () => void; busy: boolean;
  taskId?: string; competition?: Competition | null;
  stale?: boolean; unavailable?: boolean; refresh?: () => void; optimization?: ReactNode;
};

function activity(execution: CandidateExecution) {
  if (execution.recoveredFrom) return '沿用原文件，未重新调用模型';
  if (execution.finishedAt || execution.status === 'verifying') {
    return execution.files.length ? '改动了 ' + execution.files.length + ' 个文件' : '没有记录到文件改动';
  }
  // 命令只在结束时上报，服务端最多保留最近 64 条。生成期间不根据空文件列表判断进展。
  const count = execution.commands.length;
  if (count) return count === 64 ? '已记录最近 64 条命令' : '已记录 ' + count + ' 条命令';
  if (execution.summary.trim()) return '有新的模型说明';
  return execution.status === 'cancelling' ? '等待执行结束' : '等待模型回报进展';
}

function Elapsed({execution}: {execution: Parameters<typeof executionDuration>[0]}) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const active = !execution.finishedAt && laneInProgress(execution);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return <span>用时 {executionDuration(execution)}</span>;
}

function LaneCard({lane}: {lane: LaneState}) {
  const {slot, state, label, execution} = lane;
  const summary = execution && !execution.recoveredFrom && execution.summary.trim();
  return <article className="live-lane" aria-label={'方案 ' + slot} data-slot={slot} data-state={state}>
    <div className="live-caption">
      <strong>{slot}</strong>
      <span className="live-state" role="status">{label}</span>
    </div>
    {execution && <>
      <ExecutionModel execution={execution}/>
      <div className="live-metrics">
        <span>{activity(execution)}</span>
        {!execution.recoveredFrom && <Elapsed execution={execution}/>}
      </div>
      {summary && <details className="live-note">
        <summary>最近的模型说明</summary>
        <p className="task-prose">{summary}</p>
      </details>}
      {execution.error && state === 'issue' && <details className="live-note">
        <summary>查看原因</summary>
        <p className="task-prose">{execution.error}</p>
      </details>}
    </>}
  </article>;
}

function LaneCards({lanes}: {lanes: LaneState[]}) {
  return <div className="live-lanes" data-count={lanes.length}>
    {lanes.map(lane => <LaneCard lane={lane} key={lane.execution?.id ?? lane.slot}/>)}
  </div>;
}

function pairUpdate(lanes: LaneState[]) {
  const problem = lanes.find(item => item.state === 'issue' || item.state === 'stopped');
  if (problem) return '方案 ' + problem.slot + ' 未完成，等待本轮结束';
  const done = lanes.filter(item => item.state === 'done');
  if (done.length === 2) return '两版已生成，正在更新进度';
  const active = lanes.find(item => item.state === 'active');
  if (done.length === 1 && active) return '方案 ' + done[0].slot + ' 已生成，' + active.slot + ' 仍在制作';
}

export function ManualProgress({taskId, competition, unavailable, children}: {
  taskId: string; competition: Competition; unavailable?: boolean; children?: ReactNode;
}) {
  const lanes = unavailable ? [] : laneStates(taskId, competition);
  const fixing = lanes.filter(item => item.state === 'active' && competition.candidates.some(c =>
    c.slot === item.slot && c.kind === 'implementation' && c.executions.length === 2 &&
    !c.executions[1].recoveredFrom && c.executions[1].id === item.execution?.id));
  const title = unavailable ? '暂时无法更新执行进度'
    : competition.workflow === 'verifying' ? '正在本机检查各版结果'
    : competition.workflow === 'implementing' && fixing.length ? '正在修复方案 ' + fixing.map(item => item.slot).join('、')
    : competition.workflow === 'implementing' ? pairUpdate(lanes) ?? 'AI 正在分别制作两个方案'
    : competition.workflow === 'fusing' ? '正在把两版的优点合在一起' : workflowLabel(competition);
  return <section className="studio-progress" aria-label="执行进度">
    <div className="live-heading"><h3 role="status">{title}</h3>{children}</div>
    {!unavailable && <LaneCards lanes={lanes}/>}
    <p className="live-hint">{fixing.length ? '这是最后一轮。改完会再检查一次，然后停下。'
      : competition.workflow === 'verifying' && !competition.fusion
      ? '本机检查结束后，这里会显示结果。'
      : '保留工作台标签页，本轮结束后右上角会有通知。'}工作台不会自动改动原项目。</p>
  </section>;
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

export function AutomaticProgress({status, cancel, busy, taskId, competition, stale, unavailable, refresh, optimization}: LiveProps) {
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
  const issue = lanes.some(lane => lane.state === 'issue' || lane.state === 'stopped');
  const checkingFusion = stage === 'fusing' && lanes.some(lane => lane.slot === 'C' && lane.execution?.status === 'verifying');
  const title = repairing && repairSlots?.length
    ? (stage === 'repairing' ? '正在修复方案 ' : '正在复验方案 ') + repairSlots.join('、')
    : stage === 'implementing' ? pairUpdate(lanes) ?? '正在制作两版网页'
    : stage === 'advising' ? 'AI 正在比较两版代码'
    : stage === 'recommending' ? '正在检查电脑首屏排版，比较三版效果'
    : stage === 'optimizing' ? '正在优化推荐版并复查效果'
    : checkingFusion ? '正在复查融合后的三版网页'
    : stage === 'fusing' ? '正在把两版的优点合在一起'
    : '正在' + stages[stage];
  const phases = [
    {name: '制作网页', steps: ['preparing', 'implementing']},
    {name: '本机检查', steps: ['checking', 'repairing', 'rechecking']},
    {name: '比较方案', steps: ['advising', 'fusing', 'recommending']},
    {name: '按需优化', steps: ['optimizing']},
  ].filter(phase => order.some(step => phase.steps.includes(step)));
  const phaseIndex = phases.findIndex(phase => phase.steps.includes(stage));
  return <section className="studio-progress" aria-label="自动协作进度">
    {status.resuming && <strong className="studio-return">从现有{fromFusion ? '三版' : ' A、B '}继续 · 不重新生成</strong>}
    <div className="live-heading">
      <h3 role="status">{stale ? '上次进度 · ' + stages[stage] : current < 0 ? '正在停止自动协作' : title}</h3>
      <button type="button" className="secondary" disabled={busy || current < 0} onClick={cancel}>停止自动协作</button>
    </div>
    {!stale && current >= 0 && <ol className="studio-phases" aria-label="当前进度">{phases.map(({name}, i) =>
      <li key={name} data-done={i < phaseIndex || undefined} aria-current={i === phaseIndex ? 'step' : undefined}>{name}</li>)}</ol>}
    {stale ? <p className="live-hint">正在重新读取任务，恢复连接后会自动更新。</p>
      : unavailable ? <div className="warning" role="alert">各版进度暂时无法更新。{refresh && <button type="button" onClick={refresh}>重新读取</button>}</div>
      : !!lanes.length && <LaneCards lanes={lanes}/>}
    {!stale && stage === 'optimizing' && optimization}
    {!stale && <p className="live-hint">{checkingFusion ? '复查通过后，AI 会比较三版并给出选版建议。' : nextAction(status, issue)}</p>}
    {!stale && current >= 0 && <p className="live-return">完成后会自动显示结果。保留工作台标签页，切到别处后可以从右上角的通知回来查看。工作台不会自动采纳或合并。</p>}
    {!stale && current >= 0 && <details className="stage-details">
      <summary>查看执行步骤</summary>
      <ol className="automatic-steps">{order.map((step, i) =>
        <li key={step} data-current={step === stage || undefined}>
          <span>{i < current ? '✓' : i + 1}</span>{step === 'optimizing' && i > current ? '按需优化' : stages[step]}
        </li>)}</ol>
    </details>}
  </section>;
}
