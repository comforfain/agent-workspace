import {useContext, useEffect, useRef, useState} from 'react';
import type {ResultSummary} from '../shared/result-summary';
import {AgentContext, useDefaultAgent} from './agents';
import {api} from './api';
import {compareResults, type CompareInput} from './result-comparison';
import {reviewKey, type ResultOption} from './result-review';
import {Glyph} from './workspace-art';
import './result-summary.css';

export type PreviewEvidence = {issueSlots:string[]; mismatch:boolean; code?:string|null; visual?:string|null};

type Props = {
  taskId:string; choices:ResultOption[]; inputs:CompareInput[];
  selected?:string; warning:boolean; unavailable:boolean; disabled:boolean;
  onFeedback?:(slot:string) => void;
  previewEvidence?: PreviewEvidence;
  reviewed:boolean; onBusy:(busy:boolean) => void;
};

function canExplain(taskId:string, choices:ResultOption[]) {
  return !!taskId && (choices.length === 1 || choices.length === 2) &&
    new Set(choices.map(item => item.slot)).size === choices.length &&
    new Set(choices.map(item => item.target.candidateId)).size === choices.length &&
    new Set(choices.map(item => item.target.executionId)).size === choices.length &&
    choices.every(({slot,target}) => target.taskId === taskId && !!target.candidateId && !!target.executionId &&
      !!target.snapshotHash && (slot === 'A' || slot === 'B') &&
      (target.mode === 'competition' || (target.mode === 'pair' && choices.length === 1 && slot === 'A')));
}

// 请求里只带已经展示给用户的版本编号，任务内容和代码由服务端重新核对。
export async function askForSummary(taskId:string, choices:ResultOption[], signal:AbortSignal, request=api<ResultSummary>) {
  const mismatch = () => Error('总结和当前版本对不上，请重新打开任务。');
  if (!canExplain(taskId,choices)) throw mismatch();
  signal.throwIfAborted();
  const targets = choices.map(({target:{taskId,mode,candidateId,executionId,snapshotHash}}) =>
    ({taskId,mode,candidateId,executionId,snapshotHash}));
  const value = await request('/tasks/'+encodeURIComponent(taskId)+'/result-summary',{targets,confirm:true},signal);
  signal.throwIfAborted();
  const line = (text:unknown) => typeof text === 'string' && text.length <= 180 && !!text.trim() && !/[\p{Cc}\p{Cf}]/u.test(text);
  if (!value || !Array.isArray(value.items) || !Array.isArray(value.targets) || value.targets.length !== choices.length ||
    value.items.length !== choices.length || !line(value.reason) || (value.model !== null && typeof value.model !== 'string') ||
    (value.choice !== null && (choices.length !== 2 || !choices.some(c => c.slot === value.choice))) ||
    choices.some(({slot,target},i) => {
      const item = value.items[i];
      const source = value.targets[i];
      return !source || reviewKey(slot,source) !== reviewKey(slot,target) || item?.slot !== slot ||
        !line(item.change) || !line(item.risk) || !line(item.tryIt);
    })) throw mismatch();
  return value;
}

// 补测只为选中版读取。切换后保留对比卡未涵盖的告警，正在读取时不能当作已消除。
export function summaryWarnings(previous:string[], {inputs,selected,warning,unavailable}:
  Pick<Props,'inputs'|'selected'|'warning'|'unavailable'>) {
  if (unavailable || !selected || inputs.length !== 2) return previous;
  const row = compareResults(inputs).rows.find(item => item.slot === selected);
  if (!row || (warning && row.tone === 'warn') || previous.includes(selected) === warning) return previous;
  return warning ? [...previous,selected] : previous.filter(slot => slot !== selected);
}

export function SummaryReport({answer,inputs,selected,warning,warnings = [],previewEvidence,onFeedback}:
  Pick<Props,'inputs'|'selected'|'warning'|'previewEvidence'|'onFeedback'> & {answer:ResultSummary; warnings?:string[]}) {
  const pair = answer.items.length === 2;
  const preferred = answer.choice;
  // 单版协议不作排名，choice 总为空，但这一版的检查和试用记录仍然有效。
  const subject = pair ? preferred : answer.items[0].slot;
  const comparison = pair ? compareResults(inputs) : undefined;
  const reported = subject && inputs.some(item => item.slot === subject && item.trial === 'issue');
  // AI 只看代码。验收发现的问题优先，不能用代码偏好盖过没通过的检查。
  const previewIssue = subject && previewEvidence?.issueSlots.includes(subject);
  const contradicted = subject && (previewIssue || comparison?.rows.find(row => row.slot === subject)?.tone === 'warn' ||
    (comparison?.purpose === 'try' && comparison.suggested !== subject) ||
    (!pair || selected === subject ? warning : warnings.includes(subject)));
  const differing = preferred && [previewEvidence?.code,previewEvidence?.visual].some(slot => slot && slot !== preferred);
  const title = previewEvidence?.mismatch ? '请先核对网页版本'
    : reported ? '先看看你试出的问题'
    : contradicted ? '请先核对方案 ' + subject + ' 的问题'
    : differing ? '这次的代码分析和先前的评审意见不同'
    : preferred ? '从代码看，AI 更看好方案 ' + preferred
    : pair ? 'AI 没有选出更好的一版' : 'AI 总结 · 方案 ' + answer.items[0].slot;
  return <section aria-label="AI 总结" className="summary-report">
    <h4>{title}</h4>
    {previewEvidence?.mismatch ? <p className="summary-caution">网页检查记录和当前版本对不上，暂不推荐。请刷新预览后再试。</p>
      : reported ? <p className="summary-caution">你在试用方案 {subject} 时发现了问题。先修好再试，暂不推荐这版。</p>
      : contradicted ? <p className="summary-caution">{previewIssue ? '方案 ' + subject + ' 的网页试用还有问题，暂不推荐。请先核对实际操作。'
      : pair ? '暂不推荐。请先查看方案 ' + subject + ' 的检查记录和问题提示。'
      : '请先看上方的问题提示，再按下面的步骤试试实际效果。'}</p>
      : differing ? <p>这次只读代码，倾向方案 {preferred}。用同一个操作试试两版，再决定哪版更合适。</p>
      : <p>{answer.reason}</p>}
    <div className="summary-versions">{answer.items.map(item => <article key={item.slot}>
      {pair && <h5>方案 {item.slot}</h5>}
      <dl>
        <dt>改了什么</dt><dd>{item.change}</dd>
        <dt>要留意</dt><dd>{item.risk}</dd>
        <dt>这样试试</dt><dd>{item.tryIt}</dd>
      </dl>
      {onFeedback && <button type="button" className="summary-feedback"
        onClick={() => onFeedback(item.slot)}>记录{pair ? ' ' + item.slot + ' 的' : ''}试用结果</button>}
    </article>)}</div>
    <p className="summary-source">{answer.model || '默认模型'} · 只读了代码和任务资料，没运行程序。请结合实际检查结果决定。</p>
  </section>;
}

export function TaskSummary(props:Props) {
  const enabled = useContext(AgentContext)?.canSummarizeResult;
  const agent = useDefaultAgent();
  if (!enabled || !agent?.installed || !agent.capabilities.readOnly || !agent.capabilities.cancellation ||
    !canExplain(props.taskId,props.choices)) return null;
  const choices = [...props.choices].sort((a,b) => a.slot.localeCompare(b.slot));
  const name = agent.name + ' · ' + (agent.defaultModel?.model || '默认模型');
  const key = JSON.stringify([agent.id,name,...choices.map(c => reviewKey(c.slot,c.target))]);
  return <SummaryRequest key={key} {...props} choices={choices} model={name}/>;
}

function SummaryRequest({taskId,choices,reviewed,warning,inputs,selected,previewEvidence,model,disabled,unavailable,onBusy,onFeedback}:Props & {model:string}) {
  const [confirm,setConfirm] = useState(false);
  const [answer,setAnswer] = useState<ResultSummary>();
  const [error,setError] = useState('');
  const [working,setWorking] = useState(false);
  const [expanded,expand] = useState(true);
  const [warnings,setWarnings] = useState<string[]>([]);
  useEffect(() => {
    setWarnings(previous => summaryWarnings(previous,{inputs,selected,warning,unavailable}));
  },[inputs,selected,warning,unavailable]);
  const pending = useRef<AbortController | null>(null);
  const notify = useRef(onBusy);
  notify.current = onBusy;
  useEffect(() => () => {
    if (!pending.current) return;
    pending.current.abort();
    pending.current = null;
    notify.current(false);
  },[]);

  async function ask() {
    if (!confirm || pending.current || disabled || unavailable) return;
    const controller = new AbortController();
    pending.current = controller;
    setWorking(true);
    setConfirm(false);
    notify.current(true);
    try {
      const result = await askForSummary(taskId,choices,controller.signal);
      if (!controller.signal.aborted) setAnswer(result);
    } catch (reason) {
      if (pending.current === controller) setError(controller.signal.aborted ? '已请求停止。不会自动重试。'
        : reason instanceof Error && !(reason instanceof TypeError) ? reason.message : '没能拿到总结，请检查工作台连接。');
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setWorking(false);
        notify.current(false);
      }
    }
  }
  if (working) return <div className="summary-entry">
    <p role="status">AI 正在读这次的改动，原项目不会改变。</p>
    <button className="secondary" type="button" onClick={() => pending.current?.abort()}>停止总结</button>
  </div>;
  if (unavailable) return null;
  const pair = choices.length === 2;
  if (confirm) return <section className="summary-confirm" aria-label="确认生成 AI 总结">
    <h4>{pair ? '让 AI 比较 A、B 两版？' : '让 AI 解释方案 ' + choices[0].slot + ' 的改动？'}</h4>
    <p>将把任务需求、验收要求、{pair ? '两版' : '这版'}改动的文件名和代码差异{reviewed && '、B 的审查意见'}交给 {model}。</p>
    <p>请先确认改动里没有敏感信息。使用 1 次模型额度，不发截图，不运行代码，不自动采用。总结只留在本页。</p>
    <div>
      <button type="button" className="primary" disabled={disabled} onClick={() => void ask()}>确认生成</button>
      <button type="button" className="secondary" onClick={() => setConfirm(false)}>取消</button>
    </div>
  </section>;
  return <div className="summary-entry">
    {answer ? <>
      {expanded && <SummaryReport answer={answer} inputs={inputs} warning={warning} warnings={warnings} selected={selected}
        previewEvidence={previewEvidence} onFeedback={disabled ? undefined : onFeedback}/>}
      <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>{expanded ? '收起总结' : '查看这次的 AI 总结'}</button>
    </> : <>
      {error ? <p role="alert">{error}</p>
        : <p>{pair ? '还想比较两版的差异和风险？' : '需要更详细的解释和试用建议？'}<span>可选，使用 1 次模型额度</span></p>}
      <button className="secondary" type="button" disabled={disabled}
        onClick={() => {setConfirm(true); setError('');}}><Glyph name="discussion"/>让 AI 总结</button>
    </>}
  </div>;
}
