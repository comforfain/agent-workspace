import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Competition } from '../server/competition-store';
import type { Advice, AdviceResponse } from '../shared/advice';
import { api } from './api';
import { requestWebReview } from './web-review-request';
import { useDefaultAgent } from './agents';
import { reviewOptions } from './review';

// 当前版本的评审才可展示。新评审无效时也不回退到较早的推荐。
export function currentAdvice<T extends Advice>(value: T | undefined, version: string | undefined, eligible: string[]) {
  return value && version && value.runId === version && (value.choice === null || eligible.includes(value.choice))
    && typeof value.reason === 'string' && value.reason.trim() && typeof value.caution === 'string' && value.caution.trim()
    && (value.model === null || (typeof value.model === 'string' && value.model.trim())) ? value : undefined;
}

export function conclusion(record: Competition) {
  const run = record.acceptance;
  if (!run || run.legacy || run.id === record.fusion?.baseRunId) return null;
  const options = reviewOptions(record, run);
  const passed = options.filter(item => item.available);
  const complete = options.length > 0 && options.length === record.candidates.length && options.every(item => item.complete)
    && new Set(options.map(item => item.candidateId)).size === options.length
    && new Set(options.map(item => item.slot)).size === options.length;
  const all = complete && passed.length === options.length;
  const count = run.suite.cases.length;
  const slots = passed.map(item => item.slot).join('、');
  const headline = !complete ? '本轮检查还不完整'
    : all ? slots + (passed.length > 1 ? ' 都' : ' ') + '通过了 ' + count + ' 项检查'
    : passed.length ? '方案 ' + slots + ' 通过了全部检查'
    : '还没有方案通过全部检查';
  const canAsk = !!(complete && !record.merge && record.status === 'succeeded' && record.finishedAt && run.finishedAt
    && passed.length && options.length >= 2 && options.every(item => item.succeeded));
  const detail = !complete ? '部分结果缺失或已过期。请展开检查记录，查看原因或重新检查。'
    : !passed.length ? '先看下面没通过的示例。修好后可以重新检查，暂时不要应用到项目。'
    : all && passed.length > 1 ? '这些例子里看不出谁更好。请对照下方示例查看效果，再决定用哪版。'
    : '按检查结果，优先考虑方案 ' + slots + '。其他方案还有未通过的例子。';
  const saved = record.review?.runId === run.id ? record.review : undefined;
  const selected = saved && passed.find(item => item.slot === saved.choice && saved.candidateId === item.candidateId
    && saved.snapshotId === item.snapshot?.id && saved.snapshotHash === item.snapshot?.hash
    && saved.targetBranch === record.target?.branch && saved.targetHead === record.target?.head);
  const selection = saved?.choice === 'defer' ? '你选择了稍后再决定。'
    : selected && complete ? '你已选方案 ' + selected.slot + '。确认写入后才会改原项目。' : undefined;
  return {headline, detail, canAsk, passed, selection};
}


export function WebAdviceDetails({advice, note, comparison, embedded, title}: {
  advice: Advice; note: string; comparison?: ReactNode; embedded?: boolean; title?: string;
}) {
  const explanation = <div className="web-advice-body">
    <p>{advice.reason}</p>
    <p><strong>还要留意</strong>　{advice.caution}</p>
    <small>{advice.model || '默认模型'} · {note}</small>
  </div>;
  // 优化版本页已有「推荐理由」入口，展开一次即可读到评审内容。
  if (embedded && comparison) return <>
    {explanation}
    <details className="web-advice-details">
      <summary>查看三版差异</summary>
      {comparison}
    </details>
  </>;
  return <details className="web-advice-details">
    <summary>{title ?? (comparison ? '查看三版差异、理由和注意事项' : '查看理由和注意事项')}</summary>
    {explanation}
    {comparison}
  </details>;
}

export function AdviceResult({advice, automatic = false, web = false, headline}: {
  advice: Advice; automatic?: boolean; web?: boolean; headline?: string;
}) {
  const verdict = headline ?? (advice.choice ? 'AI 推荐方案 ' + advice.choice : 'AI 暂时分不出优劣');
  if (automatic || web) return <section className="advice-result" aria-label="AI 建议" role="status">
    <h4 className="advice-conclusion">{verdict}
      <span>{headline && '代码评审'}{automatic ? '依据代码和本机检查记录，未看到画面。' : '仅比较代码，未看到画面。'}</span>
    </h4>
    <WebAdviceDetails advice={advice} note="建议在服务重启后失效。"/>
  </section>;
  const note = '建议仅在本页显示，未自动保存或合并';
  return <section className="advice-result" aria-label="AI 建议" role="status">
    <h4>{verdict}</h4>
    {advice.reason.length + advice.caution.length > 140 ? <WebAdviceDetails advice={advice} note={note}/> : <>
      <p>{advice.reason}</p>
      <p><strong>还要留意</strong>　{advice.caution}</p>
      <small>{advice.model ?? '默认模型'} · {note}</small>
    </>}
  </section>;
}

type AdviceProps = {
  competition: Competition; disabled: boolean; busy: boolean; onBusy: (busy: boolean) => void;
  advice?: Advice; onAdvice: (result: Advice) => void;
};

export function Decision(props: AdviceProps) {
  const summary = conclusion(props.competition);
  const run = props.competition.acceptance;
  if (!summary || !run) return null;
  return <AdviceBox {...props} enabled={summary.canAsk} headline={summary.headline} detail={summary.detail} selection={summary.selection}
    eligible={summary.passed.map(item => item.slot)} version={run.id}/>;
}

// 确认及请求只属于这一轮。切换任务、进入历史记录或复测都会使旧请求失效。
export function AdviceBox({competition, disabled, busy, onBusy, advice, onAdvice, enabled, headline, detail, version, eligible, web, selection}: AdviceProps & {
  enabled: boolean; headline: string; detail: string; version: string; eligible: string[]; web?: boolean; selection?: string;
}) {
  const agent = useDefaultAgent();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => {
    if (request.current) {
      request.current.abort();
      request.current = null;
      onBusy(false);
    }
  }, [onBusy]);
  const supported = agent?.installed && agent.capabilities.readOnly && agent.capabilities.cancellation;
  const canAsk = enabled && supported;
  const result = enabled ? currentAdvice(advice, version, eligible) : undefined;
  const name = agent?.name + ' · ' + (agent?.defaultModel?.model || '默认模型');
  async function ask() {
    if (request.current || !canAsk || !confirming || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    onBusy(true);
    setError('');
    setConfirming(false);
    try {
      const target = {competitionId: competition.id, confirm: true};
      const {advice: value} = web
        ? await requestWebReview(competition.taskId, 'code', {...target, expectedVersion: version}, controller.signal)
        : await api<AdviceResponse>('/tasks/' + encodeURIComponent(competition.taskId) + '/advice',
          {...target, expectedRunId: version}, controller.signal);
      if (controller.signal.aborted) return;
      if (!currentAdvice(value, version, eligible)) {
        throw new Error('建议与本轮结果不符，已忽略。');
      }
      onAdvice(value);
    } catch (reason) {
      if (request.current === controller) setError(controller.signal.aborted ? '已请求停止，本次不会采用建议。' :
        reason instanceof Error ? reason.message : '没有收到建议，可以稍后重试。');
    } finally {
      if (request.current === controller) {
        request.current = null;
        onBusy(false);
      }
    }
  }
  return <section className="decision-brief" aria-label={web ? "网页技术点评" : "检查结论"}>
    <div className="decision-row">
      <div><h3>{headline}</h3>
        {selection && <p><strong>{selection}</strong></p>}
        {enabled && advice && !result && <p>上次的建议和本轮检查对不上，已隐藏。</p>}
        {!result && <p>{web && enabled && !supported ? '默认助手暂时无法评审，你仍可自己选择。' : detail}</p>}
      </div>
      {canAsk && !result && !confirming && !busy && <button type="button" className="secondary" disabled={disabled}
        onClick={() => { setConfirming(true); setError(''); }}>{web ? '让 AI 比较代码' : '让 AI 帮我选'}</button>}
    </div>
    {result && <AdviceResult advice={result}/>}
    {confirming && canAsk && <div className="advice-confirm">
      <p>将任务目标、验收标准、各方案的文本改动{!web && '和检查分数'}发送给 <strong>{name}</strong>，使用一次账号额度。
        请确认其中没有敏感信息。AI 只给建议，无法看到实际页面，也不会替你应用改动。</p>
      <div className="task-actions">
        <button type="button" className="primary" disabled={disabled || busy} onClick={() => void ask()}>确认并获取建议</button>
        <button type="button" className="secondary" onClick={() => setConfirming(false)}>取消</button>
      </div>
    </div>}
    {busy && request.current && <div className="task-actions" role="status">AI 正在对比方案…
      <button type="button" className="secondary" onClick={() => request.current?.abort()}>停止评审</button></div>}
    {error && <p className="warning" role="alert">{error}</p>}
  </section>;
}
