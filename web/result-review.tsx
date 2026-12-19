import type {ReactNode, Ref} from 'react';
import {functional, type LocalReport} from '../shared/local-checks';
import type {ProjectTrialTarget} from '../shared/project-trial';
import type {TestInventory} from '../shared/test-inventory';
import {api} from './api';
import {ReportRow} from './check-report';
import {checkStatus} from './inspection-summary';
import {TestCoverage} from './test-coverage';
import {Glyph} from './workspace-art';
import type {GuideAction} from './result-brief';
import {compareResults, type CompareInput} from './result-comparison';
import {validInventory, validLocalReport, type resultVerdict} from './result-verdict';
import './result-review.css';

export type ResultOption = {slot:string; target:ProjectTrialTarget};
export type Recheck = {report:LocalReport; testInventory:TestInventory};
export type CheckEntry = Recheck | {error:string} | {phase:'waiting'|'checking'};

export function reviewKey(slot:string, target:ProjectTrialTarget, state?:string) {
  return JSON.stringify([slot, target.taskId, target.mode, target.candidateId,
    target.executionId, target.snapshotHash, state]);
}

// 只给采用后的页面找回同一份副本的验收记录。不能当作对采用提交的复查。
export function beforeAdoption(results:Record<string, CheckEntry>, slot:string, target:ProjectTrialTarget) {
  if (results[reviewKey(slot,target,'merged')]) return;
  const prior = results[reviewKey(slot,target)];
  if (prior && 'report' in prior && validLocalReport(prior.report,slot,target.snapshotHash)) return prior.report;
}

export function copyCheckLabel(copyReviewed?:boolean) {
  return copyReviewed ? '采用前的副本验收' : '采用前的自动检查';
}

// 刷新不会重发验收请求。只有本次用户选择的执行记录能接收这份报告。
export async function checkResult({slot, target}: ResultOption, signal:AbortSignal,
  request = api<Recheck>): Promise<Recheck> {
  const response = await request('/tasks/' + encodeURIComponent(target.taskId) + '/result-check',
    {...target, slot, confirm:true}, signal);
  signal.throwIfAborted();
  const {report, testInventory: inventory} = response;
  if (!validLocalReport(report, slot, target.snapshotHash) || !validInventory(inventory)) {
    throw Error('验收结果与这版文件对不上，请重新打开任务。');
  }
  return response;
}

// 同一任务只能占用一次工作区。两版依次验收，单版失败不重试，也不覆盖另一版。
export async function checkVersions(options:ResultOption[], signal:AbortSignal,
  update:(option:ResultOption, value:CheckEntry) => void, request = api<Recheck>) {
  if (signal.aborted) return;
  for (const item of options) update(item, {phase:'waiting'});
  for (const item of options) {
    if (signal.aborted) return;
    update(item, {phase:'checking'});
    let entry:CheckEntry;
    try {
      entry = await checkResult(item, AbortSignal.any([signal,AbortSignal.timeout(90000)]),request);
    } catch (reason) {
      const error = reason instanceof Error && reason.name === 'TimeoutError' ? '检查超时了。请稍后重新验收。'
        : reason instanceof Error && !(reason instanceof TypeError) ? reason.message : '暂时连不上工作台，请稍后重新验收。';
      entry = {error:error || '这次检查没能完成。'};
    }
    if (!signal.aborted) update(item,entry);
  }
}

export function ReviewPicker({inputs, selected, disabled, choose, start, hasOverview, guideAction, selectionAbove}: {
  inputs:CompareInput[]; selected:string; disabled:boolean;
  choose:(slot:string) => void; start?:() => void; hasOverview?:boolean; guideAction?: GuideAction; selectionAbove?:boolean;
}) {
  const {headline,detail,rows,suggested,purpose} = compareResults(inputs);
  const running = inputs.find(item => item.checking);
  const pending = !!running || inputs.some(item => item.waiting);
  const both = inputs.every(item => item.fresh);
  // 首屏已有逐版说明。出错或正在验收时，操作区仍要交代是哪一版、进展到哪里。
  const compact = hasOverview && start && !pending && !inputs.some(item => item.error);
  const runBoth = start && guideAction !== 'both' && <button type="button" className={both || guideAction ? 'secondary' : 'primary'} disabled={disabled || pending}
    aria-describedby="compare-scope" onClick={start}><Glyph name="layers"/>
    {running ? '正在验收 ' + running.slot + '…' : pending ? '等待验收' : both ? '重新验收两版' : '验收两版'}</button>;
  const scope = <p id="compare-scope">{start ? '验收两版时，在本机依次检查 A、B，不用 AI 额度。补测需单独确认。' : ''}查看和验收都不会改原项目。</p>;
  // 两版卡片就在上方时可以直接选版。中间隔着网页预览时，在检查区也保留切换入口。
  if (selectionAbove && hasOverview && (pending || compact || guideAction === 'remaining')) {
    return <div className="review-both">{scope}{!pending && runBoth}</div>;
  }
  const initial = !pending && inputs.every(item => !item.fresh && !item.error && !item.preview && !item.assistantIssue && item.trial !== 'issue');
  const showingIssue = !pending && !inputs.some(item => item.error || item.preview) && inputs.some(item => item.slot === selected && item.trial === 'issue');
  return <section className="review-picker" aria-label="两版检查结果">
    <header>
      {compact ? <div className="review-switch" role="group" aria-label="选择要验收的方案">
        {rows.map(({slot,tone}) => <button key={slot} type="button" disabled={disabled}
          aria-pressed={selected === slot} onClick={() => choose(slot)}>
          方案 {slot}
          {tone === 'warn' ? <span className="review-attention">待核实</span>
            : suggested === slot && purpose === 'try' ? <span>建议先试</span> : null}
        </button>)}
      </div> : <div role="status" aria-atomic="true">
        <strong>{!start ? '查看已有记录' : initial
          ? '想先检查哪一版？' : headline}</strong>
        <p>{!start ? '下次启动新版工作台后，就能一起验收两版。'
          : initial ? '可以一起检查，也可以点下面的方案单独看。'
          : showingIssue ? '试用反馈和自动检查分开显示。重新验收会保留你的反馈。' : detail}</p>
      </div>}
      {runBoth}
    </header>
    {scope}
    {!compact && <div role="group" aria-label="选择要验收的方案">
      {rows.map(({slot,source,summary,tone},i) => <button key={slot} type="button" disabled={disabled || pending}
        aria-pressed={selected === slot} data-tone={tone} onClick={() => choose(slot)}>
        <span className="review-option-name">方案 {slot}
          {selected === slot && <span>正在查看</span>}
          {!pending && suggested === slot && purpose && <span data-purpose={purpose}>
            {purpose === 'retry' ? '需要重验' : purpose === 'check' ? '待验收' : '建议先试'}
          </span>}
          {inputs[i].trial && <span data-trial={inputs[i].trial}>
            {inputs[i].trial === 'issue' ? '我试出了问题' : '我试过，正常'}
          </span>}</span>
        <span className="review-option-result">{inputs[i].trial && !inputs[i].waiting ? '自动检查 · ' + summary : summary}</span>
        <span className="review-option-source">{source}</span>
      </button>)}
    </div>}
  </section>;
}

type SummaryProps = {
  guideAction?: GuideAction;
  detailsRef?:Ref<HTMLDetailsElement>;
  slot:string; applied:boolean; verified:boolean; disabled:boolean; checking:boolean; waiting?:boolean; error?:string;
  copyReviewed?:boolean;
  local?:LocalReport; previous?:LocalReport; inventory?:TestInventory; supplemented:boolean;
  verdict:ReturnType<typeof resultVerdict>; start?:() => void; children?:ReactNode;
};

export function ReviewSummary({slot, applied, verified, copyReviewed, disabled, checking, waiting, error, detailsRef, guideAction,
  local, previous, inventory, supplemented, verdict, start, children}: SummaryProps) {
  const previousPass = !verified && verdict.tone === 'ok';
  const historical = applied && !verified && !!local;
  const source = verified ? '本次验收' : applied ? copyCheckLabel(copyReviewed) : '上次检查';
  const pending = checking || waiting;
  // 首屏已有结论时，下方只留核对范围和明细。失败原因、补测和采用后的检查记录仍然单独显示。
  const topCheck = guideAction === 'check';
  const compact = !applied && !pending && !error && !!start && !!guideAction;
  const tone = pending ? 'neutral' : error ? 'warn' : previousPass ? 'neutral' : verdict.tone;
  const compare = local && previous && local.slot === previous.slot && local.version === previous.version &&
    local.snapshotHash !== previous.snapshotHash;
  const date = local && Number.isFinite(Date.parse(local.checkedAt)) && new Date(local.checkedAt);
  const tried = new Set(local?.checks.filter(c => functional(c) && checkStatus(c) === 'pass').map(c => c.label.trim()).filter(Boolean));
  // 同名操作在多处出现时，任一处失败或未测都不能列为通过。
  for (const item of local?.checks ?? []) if (checkStatus(item) !== 'pass') tried.delete(item.label.trim());
  return <section className="result-review" aria-label={'方案 ' + slot + ' 的验收结果'} data-tone={tone} data-compact={compact || undefined}>
    {!topCheck && <header>
      <div className="review-target"><strong>{!start ? '方案 ' + slot + ' 的检查记录'
        : verified ? '方案 ' + slot + ' 的验收结果' : '验收方案 ' + slot}</strong>
        <span>{applied ? '检查当时采用的版本，不包括之后的改动' : '只检查副本，不改原项目'}</span>
      </div>
      {start && <button className={verified || guideAction ? 'secondary' : 'primary'} type="button" disabled={disabled || pending} onClick={start}
        aria-describedby="review-scope"><Glyph name="search"/>{checking ? '正在验收…' : waiting ? '等待验收' : verified || error ? '重新验收' : '一键验收'}</button>}
    </header>}
    <p id="review-scope">{topCheck ? applied
      ? '只检查当时采用的版本，不包括之后的改动，不用 AI 额度。项目自带的测试只读取已有结果。'
      : '只检查副本，不改原项目。项目自带的测试只读取已有结果。' : start
      ? '用本机的示例检查文件和支持的功能，不用 AI 额度。项目自带的测试只读取已有结果。'
      : '目前可以查看已有记录。下次启动新版工作台后，就能用「一键验收」重新检查。'}</p>
    {!compact && <div className="review-verdict" role="status" aria-atomic="true">
      <span className="review-symbol" aria-hidden="true">{tone === 'ok' ? <Glyph name="check"/> : tone === 'warn' ? '!' : 'i'}</span>
      <div>
        <strong>{checking ? '正在核对文件和检查结果…' : waiting ? '等待验收，上一版完成后开始。' : error ? (topCheck ? '失败原因' : '这次没能完成验收')
          : historical && previousPass ? '副本检查记录' : previousPass ? '上次检查通过了'
          : !start ? '已有记录 · ' + verdict.headline : verdict.headline}</strong>
        {!pending && !error && tried.size > 0 && <p>已通过的操作有{[...tried].join('、')}。</p>}
        {!pending && <p>{error || (historical ? '这份记录来自副本，不包括采用后的改动。' : verdict.detail)}</p>}
        {!pending && !error && date && <span>{source} · <time dateTime={local.checkedAt}>
          {date.toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})}
        </time></span>}
      </div>
    </div>}
    {!error && !pending && <>
      {local && <div className="check-report"><ReportRow key={slot} report={local} detailsRef={detailsRef}
        previous={compare ? previous : undefined} label="本机检查"/></div>}
      {inventory?.status !== 'complete' && <TestCoverage inventory={inventory} result supplemented={supplemented}/>}
      {children}
    </>}
  </section>;
}
