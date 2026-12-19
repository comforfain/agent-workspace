import {useState, type ReactNode} from 'react';
import type {Competition} from '../server/competition-store';
import {fileKinds, type ChangedFile} from './file-changes';
import {ChangeCompare} from './change-compare';
import type {MergeReceipt} from '../shared/merge';
import type {LocalReport} from '../shared/local-checks';
import {copyCheckLabel, type ResultOption} from './result-review';
import {validLocalReport, type resultVerdict} from './result-verdict';
import {checkDetail, checkStatus, inspectionFocus, inspectionSummary, operationSummary} from './inspection-summary';
import {compareResults, type CompareInput} from './result-comparison';
import {changeNote, changeScope, reportedFailure} from './change-note';
import {Glyph} from './workspace-art';
import './result-brief.css';

type Changes = {files:ChangedFile[]; summary:string};

// 助手原话只用于解释意图。文件数和删除提醒来自本轮保存的差异，不能从回复里猜。
export function ChangeLine({changes, slot, revised, hideSlot}: {
  changes:Changes; slot?:string; revised?:boolean; hideSlot?:boolean
}) {
  const [open, setOpen] = useState(false);
  const {files, summary} = changes;
  if (!files.length) return null;
  const note = changeNote(summary);
  const issue = reportedFailure(summary);
  const counts = new Map<string, number>();
  for (const file of files) counts.set(file.status, (counts.get(file.status) ?? 0) + 1);
  return <article className="change-line">
    {slot && !hideSlot && <strong className="change-slot">方案 {slot}</strong>}
    <p>{note ? <><span>助手说明</span>{note}</> : changeScope(files)}</p>
    <div className="change-links">
      <details>
        <summary>
          <span>{revised && '复查版'}改动 {files.length} 个文件</span>
          {Object.entries(fileKinds).map(([kind, label]) => counts.has(kind) &&
            <span key={kind} data-kind={kind}>{label} {counts.get(kind)} 个</span>)}
          <Glyph name="down"/>
        </summary>
        <ul aria-label="改动文件清单" tabIndex={0}>{files.map(file => <li key={file.path}>
          <span data-kind={file.status}>{fileKinds[file.status]}</span><bdi>{file.path}</bdi>
        </li>)}</ul>
      </details>
      {files.some(file=>file.patch || file.truncated) && <ChangeCompare files={files} slot={slot}/>}
    </div>
    {issue && <details className="change-warning" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary><Glyph name="attention"/>查看助手标为“未通过”的说明<Glyph name="down"/></summary>
      {open && <div className="task-prose">{issue}</div>}
    </details>}
  </article>;
}

// 未完成的版本和旧执行仍在历史里，不把它们的说明配给当前可选版本。
export function competitionChange(competition: Competition, {slot, target}: ResultOption) {
  if (target.mode !== 'competition' || target.taskId !== competition.taskId || !target.snapshotHash) return;
  const candidate = competition.candidates.find(item => item.id === target.candidateId && item.slot === slot);
  const last = candidate?.executions.at(-1);
  if (last?.finishedAt && last.status === 'succeeded' && last.id === target.executionId && last.files.length) return last;
}

export function ComparisonChanges({competition, choices}: {competition:Competition; choices:ResultOption[]}) {
  const items = choices.flatMap(({slot, target}) => {
    const last = competitionChange(competition, {slot,target});
    return last ? [<ChangeLine key={last.id} slot={slot} changes={last}/>] : [];
  });
  return items.length ? <section aria-label="各版改动" className="comparison-changes">{items}</section> : null;
}

export type GuideProps = {
  receipt?:MergeReceipt;
  state?: MergeReceipt['status']; slot?:string; verified:boolean; checking:boolean; failed:boolean; checkError?:string;
  copyReviewed?:boolean; previewing?:boolean;
  trialIssue?:boolean; previewIssue?:boolean; assistantIssue?:boolean;
  canCheck:boolean; repair:boolean; deleted:boolean; verdict:ReturnType<typeof resultVerdict>; inputs:CompareInput[];
  current?:LocalReport; hash?:string; priorReports?:LocalReport[]; prepare?:() => void; disabled?:boolean;
  choose?:(slot:string,showReport?:boolean) => void; onFeedback?:(slot:string) => void;
  check?:(slot?:string) => void; previewChange?:() => void; refresh?:() => void; hasBoard?:boolean; operationError?:boolean;
  changeFor?:(slot:string) => ReactNode; editAgain?:()=>void;
};

function InspectionLine({slot,hash,report,prior,verified,compare,selected,choose,disabled,copyLabel}: {
  slot:string; hash:string; report?:LocalReport; prior?:LocalReport[]; verified:boolean; compare:boolean;
  copyLabel?:string; selected?:boolean;
  choose?:GuideProps['choose']; disabled?:boolean;
}) {
  if (!report || !validLocalReport(report,slot,hash)) return <p className="quiet">还没有这版的检查结果。</p>;
  const {previous,example,gap} = inspectionFocus(report,prior);
  const {summary,followUp} = inspectionSummary(report,previous);
  // 先解释已复现的错误，再提示尚未核实的旧问题。报告里有多个文件时只摘出一项，完整清单按需展开。
  const failed = report.checks.find(item => checkStatus(item) === 'fail');
  const issue = failed ?? report.checks.find(item=>item.unverified) ?? report.checks.find(item=>checkStatus(item) === 'skip');
  const operations = !example && !gap && operationSummary(report);
  // 结果区说明用户能观察到的行为，具体函数名和修复要求仍放在完整检查记录中。
  const fix = failed?.id === 'markdown-count' && failed.fix?.includes('countTasks')
    ? '修正这类输入的任务数量，再用相同的示例验收。' : failed?.fix?.trim();
  const showDetails = !issue && choose && (verified ? compare && !selected : !!(example || gap));
  return <div className="inspection-line">
    <span>{compare && '方案 ' + slot + ' · '}{verified ? '本次验收' : copyLabel ?? '本机自动检查'}</span>
    <time dateTime={report.checkedAt}>{new Date(report.checkedAt).toLocaleString('zh-CN',
      {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})}</time>
    {example && <div className="inspection-example">
      <Glyph name="check"/><div><strong>{example.name}{example.retested ? ' · 复测通过' : '通过'}</strong>{example.detail}</div>
    </div>}
    {!issue && gap && <div className="inspection-problem">
      <strong>还要核实</strong>上次的「{gap}」这次没测到，请手动试一下。
    </div>}
    {issue && <div className="inspection-problem" data-failed={!!failed}>
      <div><strong>{failed ? '发现的问题' : '还要核实「'+issue.label+'」'}</strong>
        {checkDetail(issue).trim() || (failed ? issue.label+'没通过。' : '这次没有测到，请手动试一下。')}</div>
      {fix && <div><strong>建议</strong>{fix}</div>}
      {choose && <button className="inspection-issue" type="button" disabled={disabled}
        onClick={()=>choose(slot,true)}>{!compare ? '查看全部检查' : failed ? '查看 '+slot+' 的问题 · '+failed.label :
          '查看 '+slot+' 的验收详情'}<Glyph name="down"/></button>}
    </div>}
    <span className="inspection-total">{summary}</span>
    {operations && <span className="inspection-operations">{operations}</span>}
    {showDetails &&
      <button className="inspection-details" type="button" disabled={disabled}
        onClick={() => choose(slot,true)}>{!compare ? '查看全部检查' : verified ? '查看 '+slot+' 的验收详情' : '查看 '+slot+' 的检查记录'}<Glyph name="down"/></button>}
    {followUp && (issue || (!gap && !example?.retested)) && <strong>{followUp}</strong>}
  </div>;
}

// 复用验收面板的判断。先看写入记录和进行中的操作，再决定能否给出采用建议。
function nextStep({state, slot, verified, checking, failed, checkError, canCheck, repair, deleted, verdict, inputs, current, hash, operationError}: GuideProps,
  comparison?: ReturnType<typeof compareResults>) {
  const hint = (title: string, text: string, link: string | undefined, tone: 'neutral'|'warn'|'ok' = 'neutral') =>
    ({title, text, link, tone});
  if (state === 'rolled_back') return hint('这次修改已撤销', '当时已恢复采用前的文件。之后的改动不在这条记录里，无需再次撤销。', undefined);
  if (state === 'interrupted') return hint('还不能确定原项目是否改过', '请先重新核对记录。核对前，工作台不会再改原项目。', '查看记录', 'warn');
  if (operationError) return hint(state === 'merged' ? '已有采用记录' : '请先核对项目的最新情况',
    '这次操作遇到了问题。重新核对只会读取记录，不会重复提交。', '查看记录', 'warn');
  if (state === 'merged') {
    const issue = repair || verdict.tone === 'warn';
    const prior = current && validLocalReport(current,slot ?? '',hash ?? '') ? '这里显示采用前的副本记录。' : '这里还没有这版的检查记录。';
    const passed = !!slot && verified && !issue && verdict.tone === 'ok';
    const scope = verified
      ? verdict.headline + '。检查结果只对应当时保存的版本。' + (passed ? '请在原项目试试常用操作。' : verdict.detail)
      : prior + (issue ? verdict.headline + '。' : '') + (canCheck && slot ? '建议先验收当时采用的版本，不用 AI 额度。' : '');
    return hint(slot ? '方案 ' + slot + ' 已用到原项目' : '已改动原项目',
      checking ? '正在检查当时采用的版本。' : failed ? '这次没能重新检查已采用的版本。'+(checkError ?? '') : scope,
      '看检查记录', checking ? 'neutral' : failed || issue ? 'warn' : passed ? 'ok' : 'neutral');
  }
  if (checking && comparison && inputs.some(item => item.checking || item.waiting)) {
    return hint(comparison.headline, comparison.detail, '查看进度');
  }
  if (checking) return hint('正在检查，请稍等', '检查结束后会更新建议。', '查看进度');
  if (!slot && comparison) {
    if (!canCheck) return hint('先看看两版的改动', '暂时只能查看已有记录。', '查看记录');
    const problem = comparison.rows.some(row => row.tone === 'warn');
    if (problem && inputs.every(item => item.trial !== 'issue' && !item.preview && !item.assistantIssue && !item.historyGap && !item.fresh && !item.error && !item.checking)) {
      const slots = comparison.rows.filter(row => row.tone === 'warn').map(row => row.slot);
      return hint('自动检查发现了问题 · 方案 ' + slots.join('、'), '先看没通过的项目。想核对现在的表现，可以一起验收。', undefined, 'warn');
    }
    // 未选版时下方还没有单版报告。等用户在卡片上点名版本，再展开对应的明细。
    return hint(comparison.headline, comparison.detail, undefined,
      problem && comparison.purpose !== 'try' ? 'warn' : 'neutral');
  }
  if (failed) return hint('这次没能完成验收', checkError || '请重新核对文件，再试一次。', '查看原因', 'warn');
  if (repair) return hint('建议先修好再用', verdict.headline + '。先核对修复要求，确认后才会交给助手。', '看检查记录', 'warn');
  if (verdict.tone === 'warn') return hint(verdict.headline, verdict.detail, '查看详情', 'warn');
  if (!canCheck) return hint('先看看之前的检查', '目前只能查看已有的检查记录。', '查看记录');
  if (!verified) {
    const prior = current && validLocalReport(current,slot ?? '',hash ?? '');
    return hint(prior ? verdict.tone === 'ok' ? '已做过自动检查，试过的功能正常' : verdict.headline : '先检查，再决定',
      prior ? '验收当前副本，核对改动后的效果。不用 AI 额度。' : '用本机示例检查这版，不用 AI 额度。', '去验收');
  }
  if (verdict.tone !== 'ok') return hint(verdict.headline, verdict.detail, '看检查详情');
  if (deleted) return hint('先确认删除的文件', '试过的功能正常。请核对文件清单，看看要删除的文件是否符合预期。', '看检查详情', 'warn');
  return hint('可以考虑用这版', '这次试过的功能正常。建议再试试常用操作，确认合适后再改原项目。', '看检查详情', 'ok');
}

// 整页共用这一处判断。只有首屏真正提供了同一个操作，下方才省略它。
export function guideAction(props: GuideProps) {
  const {state, slot, checking, failed, prepare} = props;
  if (state === 'rolled_back') return;
  if (state === 'interrupted' || props.operationError) return props.refresh ? 'refresh' : undefined;
  if (checking) return;
  if (state === 'merged' && slot && props.canCheck && props.check && (!props.verified || failed)) return 'check';
  if (!failed && props.repair && prepare) return 'repair';
  if (state === 'merged') return !failed && prepare ? 'feedback' : undefined;
  // 网页试用和助手说明有各自的证据，重新验收文件不能替用户解决这些疑问。
  const comparing = !slot && props.inputs.length === 2;
  if (!failed && !(comparing && props.inputs.some(item => item.error))) {
    // 已选版按单版结论先看本人反馈。未选版按两版对比的顺序先核对网页。
    if (slot && props.onFeedback && props.trialIssue) return 'trial';
    if (props.hasBoard && (props.previewIssue || comparing && props.inputs.some(item => item.preview))) return 'board';
    if (props.onFeedback && comparing && props.inputs.some(item => item.trial === 'issue')) return 'trial';
    if (props.assistantIssue || comparing && props.inputs.some(item => item.assistantIssue)) return 'explanation';
  }
  if (!props.canCheck) return;
  if (!props.verified && props.check) {
    if (comparing) {
      const comparison = compareResults(props.inputs);
      if (comparison.purpose === 'retry' || comparison.purpose === 'check') return 'remaining';
      return props.inputs.every(item => item.fresh) ? undefined : 'both';
    }
    if (slot) return 'check';
  }
  if (slot && props.verified && !failed && props.verdict.tone === 'ok' && props.previewChange) return 'preview';
  if (slot && props.verified && !failed) return 'details';
}

export type GuideAction = ReturnType<typeof guideAction>;

function GuideActions({props, action, link, remaining}: {props:GuideProps; action:GuideAction; link?:string; remaining?:string}) {
  const {state, slot, checking, disabled, check, failed, prepare, previewChange} = props;
  const editAgain = !state && slot && !checking && !failed && !props.repair && props.editAgain;
  if (state === 'rolled_back' || (!editAgain && !props.hasBoard && (action === 'explanation' || !link && !action))) return null;
  if (state === 'interrupted' || props.operationError) {
    return action === 'refresh' ? <div className="guide-buttons"><button type="button" className="primary" disabled={disabled}
      onClick={props.refresh}>重新核对记录</button></div> : null;
  }
  const both = action === 'both';
  const canCheck = both || action === 'check' || action === 'remaining';
  const retry = action === 'remaining' && props.inputs.some(item => item.error);
  return <div className="guide-buttons">
    {props.hasBoard && <a href="#result-preview" data-main={action === 'board' || undefined}>看页面效果<Glyph name="down"/></a>}
    {action === 'trial' && slot && <button type="button" className="primary" disabled={disabled}
      onClick={() => props.onFeedback?.(slot)}>查看试用反馈</button>}
    {action === 'repair' && <button type="button" className="primary" disabled={disabled} onClick={prepare}>准备修复</button>}
    {canCheck && <button type="button" className="primary" disabled={disabled} onClick={() => check?.(remaining)}
      aria-describedby={!slot ? 'compare-scope' : 'review-scope'}><Glyph name="search"/>
      {state === 'merged' ? (failed ? '重新' : '') + '验收已采用版本'
        : both ? '验收两版' : failed ? '重新验收' : props.inputs.length === 2 ? (retry ? '重新' : '') + '验收方案 ' + (remaining ?? slot) : '一键验收'}</button>}
    {(action === 'feedback' || (state === 'merged' && action === 'check' && prepare && !failed)) &&
      <button type="button" className="secondary" disabled={disabled} onClick={prepare}>反馈新问题</button>}
    {action === 'preview' && <button type="button" className="primary" disabled={disabled}
      onClick={previewChange}>{props.previewing ? '正在核对文件…' : props.deleted ? '核对删除清单' : '预览采用改动'}</button>}
    {editAgain && <button type="button" className="secondary" disabled={disabled} onClick={editAgain}>
      <Glyph name="new"/>{props.inputs.length === 2 ? '接着改方案 '+slot : '接着改'}</button>}
    {state === 'merged' && previewChange && <button type="button" className="secondary" disabled={disabled || checking}
      onClick={previewChange}>{props.previewing ? '正在核对文件…' : '查看撤销范围'}</button>}
    {link && (!canCheck || failed) && action !== 'board' && action !== 'trial' && action !== 'explanation' &&
      <a href="#result-review" data-main={action === 'details' || undefined}>{link}<Glyph name="down"/></a>}
  </div>;
}

export function ResultGuide(props: GuideProps) {
  const showResults = !props.state || props.state === 'merged';
  const settled = !props.checking && !props.failed && !props.operationError && showResults;
  const compare = !props.state && props.inputs.length === 2;
  const comparison = compare ? compareResults(props.inputs) : undefined;
  const {title, text, link, tone} = nextStep(props,comparison);
  const action = guideAction(props);
  const receipt = props.receipt?.status === props.state && (props.state === 'merged' || props.state === 'rolled_back')
    ? props.receipt : undefined;
  const canUndo = props.state === 'merged' && props.previewChange && !props.operationError;
  const remaining = action === 'remaining' ? comparison?.suggested : undefined;
  // 选中一版后仍保留两版的比较依据。复查、补测、验收失败都不算选版建议。
  const suggested = settled && props.canCheck && comparison?.purpose === 'try' ? comparison.suggested : undefined;
  const explain = settled && props.slot && comparison && props.canCheck && props.inputs.every(item => item.fresh) &&
    !props.inputs.some(item => item.error || item.preview || item.assistantIssue || item.trial === 'issue') && comparison;
  const changes = !compare && showResults && props.slot && props.changeFor?.(props.slot);
  const caution = settled && !props.state && props.slot && props.verdict.tone === 'neutral' && !props.verified &&
    props.current && validLocalReport(props.current, props.slot, props.hash ?? '') ? props.verdict.detail : undefined;
  return <section aria-label="修改结果" className="result-guide" data-tone={tone} data-history={props.state}>
    <div className="result-guide-head">
      <Glyph name={tone === 'warn' ? 'attention' : tone === 'ok' ? 'check' : 'tasks'}/>
      <div role="status" aria-atomic="true">
        <div className="guide-title">
          <strong>{compare && props.slot && !props.checking ? '方案 ' + props.slot + ' · ' : ''}{title}</strong>
          {!props.state && !props.operationError && <span className="guide-copy">这次只改了副本</span>}
        </div>
        <p>{!props.state && !props.checking && !props.operationError &&
          <b>{!props.slot && suggested ? '对比依据' : '下一步'}</b>}{text}</p>
      </div>
      <GuideActions props={props} action={action} link={link} remaining={remaining}/>
    </div>
    {comparison ? <div className="guide-grid" role="group" aria-label={props.choose && !props.hasBoard ? '选择要验收的方案' : '对比两版改动'}>{props.inputs.map((item,i) =>
      <div key={item.slot} className="guide-lane" data-selected={props.slot === item.slot || undefined}>
        <div className="guide-lane-title"><strong>方案 {item.slot}</strong>
          {item.slot === suggested && <span className="guide-choice">建议先试</span>}
          {props.slot === item.slot ? <span>正在查看</span> : props.choose && !(explain && suggested === item.slot) &&
            <button type="button" data-main={suggested === item.slot || undefined} disabled={props.disabled}
              onClick={() => props.choose?.(item.slot)}>查看方案 {item.slot}</button>}
        </div>
        {props.changeFor?.(item.slot)}
        {/* 全局忙碌只锁住操作；各版进度与下方验收区使用同一条记录。 */}
        {item.checking || item.waiting ? <p className="quiet">{comparison.rows[i].summary}…</p>
          : item.error ? <p className="warning" role="status">这版验收没完成。{!(props.slot === item.slot && props.failed && props.checkError === item.error) && item.error}</p>
          : <InspectionLine slot={item.slot} hash={item.hash} report={item.fresh ?? item.previous}
            prior={props.priorReports} verified={!!item.fresh} compare selected={props.slot === item.slot}
            choose={props.choose} disabled={props.disabled}/>}
        {item.preview && <p className="guide-caution">{item.preview === 'issue' ? '网页操作需要再试。' : '网页检查和这版对不上。'}</p>}
        {item.trial && <div className="guide-lane-title">
          <span className={item.trial === 'issue' ? 'guide-caution' : undefined}>{item.trial === 'issue' ? '你试用时发现了问题' : '你试用时觉得正常'}</span>
          {settled && props.slot !== item.slot && props.onFeedback && <button type="button"
            data-main={action === 'trial' && !props.slot && item.trial === 'issue' &&
              props.inputs.filter(input => input.trial === 'issue').length === 1 || undefined} disabled={props.disabled}
            onClick={() => props.onFeedback?.(item.slot)}>查看 {item.slot} 的反馈</button>}
        </div>}
      </div>)}</div>
      : showResults && props.slot && (changes || settled) && <div className="guide-grid">
        {changes && <div className="guide-lane"><h3><Glyph name="new"/>改了什么</h3>{changes}</div>}
        {settled && <div className="guide-lane"><h3><Glyph name="tasks"/>效果如何</h3>
          <div role="group" aria-label="试过什么">
            <InspectionLine slot={props.slot} hash={props.hash ?? ''} report={props.current} prior={props.priorReports}
              copyLabel={props.state === 'merged' ? copyCheckLabel(props.copyReviewed) : undefined}
              verified={props.verified} compare={false} choose={props.choose} disabled={props.disabled}/>
          </div>
        </div>}
      </div>}
    {settled && props.slot && props.verdict.supplement && <div className="guide-limit guide-supplement">
      <strong>{compare ? '方案 '+props.slot+' · ' : ''}项目补测</strong><span>{props.verdict.supplement}</span>
    </div>}
    {caution && <div className="guide-limit"><strong>要留意</strong><span>{caution}</span></div>}
    {explain && <div className="guide-compare" aria-label="两版对比依据">
      <strong><Glyph name="layers"/>本机对比</strong>
      <p>{explain.headline}。{explain.detail}</p>
      {suggested && suggested !== props.slot && props.choose &&
        <button type="button" disabled={props.disabled} onClick={() => props.choose?.(suggested)}>看方案 {suggested}<Glyph name="next"/></button>}
    </div>}
    {(canUndo || receipt) && <div className="guide-restore">
      {canUndo && <span><Glyph name="time"/>点「查看撤销范围」只核对文件。若原项目后来又改过，可能无法直接撤销。</span>}
      {receipt && <details className="guide-receipt"><summary>查看本机版本记录</summary>
        <div>采用提交 <code>{receipt.mergeCommit}</code></div>
        {receipt.status === 'rolled_back' && <div>撤销提交 <code>{receipt.rollbackCommit}</code></div>}
      </details>}
    </div>}
  </section>;
}
