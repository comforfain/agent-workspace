import {useContext, useRef, useState, type ReactNode} from 'react';
import {TaskMonitor} from './use-task-notices';
import type {Competition} from '../server/competition-store';
import {recoveryCandidate, recoveryFusion} from '../shared/recovery';
import {api} from './api';
import {issueMessage} from './lane-state';

type Props = {
  competition: Competition;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
} & (
  | {stage: 'pair'; ready: string; failed: string; empty?: boolean; staticOnly?: boolean; version?: string}
  | {stage: 'fusion'; version: string; fallback?: ReactNode}
);

export function RecoveryPrompt(props: Props) {
  const monitor = useContext(TaskMonitor);
  const {competition, version, disabled, onBusy} = props;
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const fusion = props.stage === 'fusion';
  const available = version && (fusion ? recoveryFusion(competition) : recoveryCandidate(competition));
  if (fusion && !available) return props.fallback ?? null;
  const failed = !fusion && !props.empty && competition.candidates.find(c => c.slot === props.failed)?.executions.at(-1);
  const writer = competition.candidates.find(c => c.slot === 'B')?.executions[0];
  async function proceed() {
    if (disabled || !available || submitting.current) return;
    submitting.current = true;
    setError('');
    setSending(true);
    onBusy(true);
    try {
      const receipt = await api<{taskId:string}>('/tasks/' + encodeURIComponent(competition.taskId) + '/automatic/resume', {
        competitionId: competition.id, version, confirmPipeline: true, confirmCheck: true,
        confirmAdvice: true, confirmWrite: true, confirmWorkspaces: true,
      });
      if (receipt?.taskId !== competition.taskId) throw new Error('回执与任务不符。');
      monitor?.discover(competition.taskId);
    } catch (reason) {
      const rejected = reason instanceof Error && 'status' in reason && typeof reason.status === 'number'
        && reason.status >= 400 && reason.status < 500;
      setError(rejected ? reason.message : '没收到继续协作的回执。请先核对最新进度，避免重复调用 AI。');
    } finally {
      // 连接中断也只刷新，不用旧确认自动重发请求。
      window.dispatchEvent(new Event('workspace-state'));
      onBusy(false);
      submitting.current = false;
      setSending(false);
    }
  }
  return <section className="resume-callout" aria-label="协作进度">
    <div className="resume-note">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>
      </svg>
      {fusion ? <div>
        <h3>方案 C 超时了，三版都有预览</h3>
        <p>本机复查不消耗额度。通过后，AI 从比较三版开始，不用重做 A、B、C，也不用再次点评 A 和 B。</p>
      </div> : <div>
        <h3>方案 {props.ready} 已完成，{props.staticOnly ? '目前只能看页面布局' : '可以先试这一版'}</h3>
        {props.staticOnly && <p>要试按钮和筛选，还需要先运行项目副本。</p>}
        {props.empty ? <p>方案 {props.failed} 超时了，没有改动文件，所以这里只显示方案 {props.ready}。AI 没有比较或融合两版。</p>
          : <p>方案 {props.failed} 没有顺利完成，可能只显示部分结果。{failed && failed.error && issueMessage(failed)}</p>}
        {available ? <p>本机复查不消耗额度。通过后，AI 从点评 A 和 B 开始，不用重做两版。</p>
          : <p>方案 {props.failed} 暂时不能从中断处继续。查看已有结果不消耗额度，重新启动助手会使用账号额度。</p>}
        {failed && failed.error && <details>
          <summary>查看方案 {props.failed} 的原因</summary>
          <p className="task-prose">{failed.error}</p>
        </details>}
      </div>}
    </div>
    {available && <details>
      <summary>继续协作 <span>最多调用 AI {fusion ? 2 : 4} 次</span></summary>
      <div className="resume-permission">
        <p>工作台会先在这台电脑上检查{fusion ? '三' : '两'}版文件，试试页面能不能操作。检查没通过就停下，不用 AI 额度。之前的超时记录会保留。</p>
        {fusion ? <>
          <p>默认模型会比较三版，不改文件。只有推荐版排版有问题时，{writer?.model ?? '方案 B 的模型'} 才会在新副本里优化一次。</p>
          <p>AI 会收到你的需求、检查标准、三版网页代码、操作结果摘要、排版统计和修改建议。截图留在本机。工作台不会自动重试、采纳或合并。</p>
        </> : <>
          <p>检查通过后，默认模型先点评 A 和 B，{writer?.model ?? '方案 B 的模型'} 再把两版的优点合到 C 里。默认模型会比较三版，需要时再由写 C 的模型优化一次。最多新建两个项目副本。</p>
          <p>AI 会收到你的需求、检查标准、网页代码和文字改动、操作结果摘要、点评、排版统计和修改建议。截图留在本机。工作台不会自动重试、采纳或合并。</p>
        </>}
        <button type="button" className="primary" disabled={disabled || sending} onClick={proceed}>
          {sending ? '正在复查…' : '确认复查并继续'}
        </button>
      </div>
    </details>}
    {error && <p className="warning" role="alert">{error}</p>}
  </section>;
}
