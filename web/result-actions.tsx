import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { AgentContext } from './agents';
import type { Competition } from '../server/competition-store';
import type { PreviewItem } from '../shared/preview';
import type { MergePreview, MergeReceipt } from '../shared/merge';
import type { LocalReport } from '../shared/local-checks';
import type { PairReview } from '../shared/pair';
import { CheckReport } from './check-report';
import type { TestInventory } from '../shared/test-inventory';
import { beforeAdoption, checkVersions, reviewKey, ReviewPicker, ReviewSummary, type CheckEntry, type ResultOption } from './result-review';
import { resultVerdict, validInventory, validLocalReport } from './result-verdict';
import { inspectionHistory } from './inspection-summary';
import { ChangeLine, ComparisonChanges, competitionChange, guideAction, ResultGuide, type GuideProps } from './result-brief';
import { reportedFailure } from './change-note';
import { previewCautions } from './result-comparison';
import { TaskSummary, type PreviewEvidence } from './result-summary';
import { TrialFeedback } from './trial-feedback';
import { readTrialDraft, saveTrialDraft, type TrialDraft } from './trial-draft';
import { pageOutcome, ProjectTests, useProjectTests } from './project-tests';
import { AdoptionChecks, type AdoptionChecksProps } from './adoption-checks';
import { feedbackLimit, repairItems } from './repair-plan';
import { useRepairDraft } from './repair-draft';
import { RepairEditor } from './repair-editor';
import { ResultFiles } from './result-files';
import { useResultAdoption, readyToConfirm, type Status } from './result-adoption';
import type { FollowUp, FollowUpSource } from '../shared/follow-up';
import { followUpResult } from './follow-up';
import { RepairFollowUp } from './repair-follow-up';
import { ChangeList } from './merge';
import { ConfirmationImpact, conflictAdvice } from './confirmation-impact';
import './result-actions.css';

export type TrialLinks = {
  slots:string[]; issues:string[]; open?:(slot:string) => void;
  cautions?:string[]; assistantIssues?:string[];
  refreshLoss?: string;
  selected?:string; applied?:string; history?:MergeReceipt['status'];
};
export type ResultTools = {
  source?:FollowUpSource; baseline?:FollowUp;
  remaining?: number;
  testInventory?: TestInventory;
  projectId?: string;
  openTask: (id: string) => void;
  onBusy: (busy: boolean) => void;
  onRecorded?: () => void;
};
type Props = ResultTools & {
  brief?: ReactNode;
  archiveHash?: string;
  assistantIssue?: boolean;
  comparingRepair?: boolean;
  afterReview?:(links:TrialLinks) => ReactNode;
  previewEvidence?: PreviewEvidence;
  children?: ReactNode | ((links:TrialLinks) => ReactNode); competition?: Competition; deleted?: boolean;
  taskId: string; choices: ResultOption[]; disabled: boolean; caution?: boolean; findings?: PairReview['findings'];
  reports?: LocalReport[]; priorReports?: LocalReport[]; review?: 'pass' | 'changes' | 'uncertain';
};

export function availableResults(record: Competition, items: PreviewItem[]): ResultOption[] {
  if (!record.finishedAt || record.acceptance || record.history?.length || record.review || record.fusion) return [];
  return items.flatMap(({slot, candidateId, executionId, snapshotHash}) => {
    if (!snapshotHash) return [];
    const option:ResultOption = {slot, target: {mode: 'competition', taskId: record.taskId, candidateId, executionId, snapshotHash}};
    return competitionChange(record, option) ? [option] : [];
  });
}

function label(choice: string) { return '方案 ' + choice; }

export function ConfirmResult({preview, busy, confirming, close, confirm, retry, ...checks}: Omit<AdoptionChecksProps,'slot'|'snapshotHash'> & {
  preview: MergePreview; busy: boolean; confirming?: boolean;
  close: () => void; confirm: () => void; retry: () => void;
}) {
  const [agreed, agree] = useState(false);
  const deadline = Date.parse(preview.expiresAt ?? '') || 0;
  const [expired, expire] = useState(() => deadline <= Date.now());
  useEffect(() => {
    if (!deadline) return;
    const timer = window.setTimeout(() => expire(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const undo = preview.operation === 'rollback';
  if (confirming) return <div className="merge-panel result-check" role="status">
    <strong>{undo ? '正在处理撤销请求' : '正在处理方案 ' + preview.choice + ' 的写入请求'}</strong>
    <p>正在等待本机工作台返回结果，请保持页面打开。</p>
  </div>;
  const blocked = preview.conflicts.length > 0 || !preview.id || !preview.files.length;
  const deleted = preview.files.filter(f => f.status === 'deleted').length;
  const title = blocked ? undo ? '暂时无法撤销这次修改' : '暂时无法采用方案 ' + preview.choice
    : undo ? '撤销后，哪些文件会恢复？' : '用方案 ' + preview.choice + ' 会改哪些文件？';
  return <div className="merge-panel result-check">
    <h4>{title}</h4>
    <ConfirmationImpact preview={preview}/>
    {!blocked && <>
      {!undo && <AdoptionChecks {...checks} slot={preview.choice} snapshotHash={preview.snapshotHash}/>}
      {!undo && <p>想恢复时，回到这条任务点「查看撤销范围」。原项目有了新改动后，可能无法直接撤销。</p>}
      <ChangeList files={preview.files} checked/>
      <details className="result-version"><summary>查看项目版本</summary>
        <p>确认后会在本机的 <code>{preview.branch}</code> 分支创建一次 Git 提交。当前版本 <code>{preview.head}</code></p>
      </details>
    </>}
    {blocked ? <div className="warning" role="alert">{conflictAdvice(preview.conflicts)}
      {preview.conflicts.length > 0 && <details><summary>查看原因</summary>{preview.conflicts.map((problem, i) => <p key={i}>{problem}</p>)}</details>}</div>
      : expired ? <p role="alert">预览时间到了，请再核对一遍文件。</p>
      : <label className="result-agree"><input type="checkbox" checked={agreed} disabled={busy} onChange={e => agree(e.target.checked)}/>
        我同意{undo ? '撤销这次修改' : '把' + label(preview.choice) + ' 写入原项目'}{deleted > 0 && '，包括删除上面标出的 ' + deleted + ' 个文件'}。</label>}
    <div className="result-buttons">
      {blocked || expired ? <button className="secondary" disabled={busy} onClick={retry}>重新核对</button> :
        <button className="primary" disabled={busy || !agreed} onClick={confirm}>
          {busy ? '正在处理…' : undo ? '确认撤销这次修改' : '确认修改原项目'}</button>}
      <button className="secondary" disabled={busy} onClick={close}>取消</button>
    </div>
  </div>;
}

export function ResultActions(props: Props) {
  const versions = props.choices.map(c => reviewKey(c.slot,c.target)).sort();
  const key = JSON.stringify([props.projectId,props.taskId,versions]);
  const deferKey = [props.taskId, ...props.choices.map(c => c.target.executionId + c.target.snapshotHash)].join('.');
  return <ResultPanel {...props} key={key} storageKey={'workspace.defer.' + deferKey}/>;
}

function ResultPanel({taskId, projectId, choices, disabled, openTask, onBusy, onRecorded, storageKey, caution, children, afterReview, competition, deleted, previewEvidence, brief, archiveHash, assistantIssue, comparingRepair,
  reports = [], priorReports, review, findings, testInventory, remaining = feedbackLimit, source, baseline}: Props & {storageKey: string}) {
  const base = '/tasks/' + encodeURIComponent(taskId);
  // 网页可能比常驻服务先更新，只有服务明确支持复查才提供入口。
  const canCheck = useContext(AgentContext)?.canCheckResult === true;
  const [status, setStatus] = useState<Status>();
  const [selected, select] = useState(choices.length === 1 ? choices[0].slot : '');
  const [later, defer] = useState(() => {
    try { return localStorage.getItem(storageKey) === '1'; } catch { return false; }
  });
  const editor = useRef<HTMLElement>(null);
  const overview = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [pending, wait] = useState<'preview' | 'confirm' | 'continue' | 'check' | 'both'>();
  const [results, save] = useState<Record<string, CheckEntry>>({});
  const [notes, setNotes] = useState<Record<string,TrialDraft>>({});
  const feedback = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const [summarizing, setSummarizing] = useState(false);
  const runningCheck = useRef<AbortController | null>(null);
  const live = useRef(false);
  const lock = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; runningCheck.current?.abort(); };
  }, []);
  const recorded = useRef(onRecorded);
  recorded.current = onRecorded;
  function update(value?: Status) {
    setStatus(value);
    if (!value) return;
    // 仅在工作台确认尚未采用时恢复。加载中、切换任务、暂时不用和网络错误都不能清空文字。
    const versions = choices.filter(c => c.target.taskId === taskId && c.target.snapshotHash)
      .map(c => reviewKey(c.slot,c.target));
    if (value.receipt) {
      if (value.receipt.status === 'merged' || value.receipt.status === 'rolled_back') {
        for (const version of versions) saveTrialDraft(projectId,version);
      }
      setNotes({});
      repair.reset();
      recorded.current?.();
    } else {
      const restored = Object.fromEntries(versions.map(version => [version,readTrialDraft(projectId,version)]));
      // 重新查询写入结果时，本页尚未保存成功的输入优先。
      setNotes(current => ({...restored,...current}));
    }
  }
  function postpone(value: boolean) {
    defer(value);
    setError('');
    try { if (value) localStorage.setItem(storageKey, '1'); else localStorage.removeItem(storageKey); } catch { /* 仅本次有效 */ }
  }
  const state = status?.receipt?.status;
  const changed = state === 'merged';
  const choice = state ? status?.choice : selected;
  const target = state ? status?.target : choices.find(item => item.slot === selected)?.target;
  // 已写入原项目后只展示当时选用的那份文件，避免把另一版的检查结果算到原项目上。
  const shown = state ? choices.filter(c => changed && choice && target && reviewKey(choice,target) === reviewKey(c.slot,c.target)) : choices;
  // 助手说明只能提醒用户回看对应版本，不能算成本机检查失败或自动生成修复要求。
  const reported = shown.filter(item => competition ? reportedFailure(competitionChange(competition,item)?.summary) : assistantIssue);
  const chosenIssue = reported.some(item => item.slot === choice);
  const visible = reports.filter(r => state
    ? changed && choice && target && validLocalReport(r, choice, target.snapshotHash)
    : choices.some(c => validLocalReport(r, c.slot, c.target.snapshotHash)));
  priorReports = priorReports?.filter(r => r && validLocalReport(r, r.slot, r.snapshotHash));
  if (testInventory && !validInventory(testInventory)) testInventory = {status:'unknown', missingCount:0, samples:[]};
  const hasDeletion = !!deleted || !!(competition && choice && target &&
    competitionChange(competition, {slot:choice,target})?.files.some(file => file.status === 'deleted'));
  // 同一个方案采用前检查副本，采用后检查当时保存的版本。两种结果不能混用。
  const key = choice && target ? reviewKey(choice,target,state) : '';
  // 试用感受只属于当前副本。即使文件相同，换执行记录、采用或撤销后也不能套用。
  const draftNote = !state && key ? notes[key] : undefined;
  const note = draftNote?.note;
  const trialIssue = note?.outcome === 'issue';
  const issues = state ? [] : choices.filter(c => notes[reviewKey(c.slot,c.target)]?.note?.outcome === 'issue').map(c => c.slot);
  const result = canCheck && key ? results[key] : undefined;
  const pair = !state && choices.length === 2 && choices.every(({slot,target}) =>
    (slot === 'A' || slot === 'B') && target.mode === 'competition' && target.taskId === taskId)
    && choices[0].slot !== choices[1].slot;
  const pendingHistory = source?.applied && (!baseline || baseline.incomplete || !!baseline.reviewCount ||
    !!baseline.python || baseline.progress || baseline.staleList);
  // 网页试用与文件验收分别核对，不能让另一版的失败影响本版，也不能用文件通过盖掉网页问题。
  function webCheck(slot?:string) {
    if (state || !slot || !previewEvidence) return;
    if (previewEvidence.mismatch) return 'mismatch' as const;
    if (previewEvidence.issueSlots.includes(slot)) return 'issue' as const;
  }
  const inputs = pair ? choices.map(({slot,target:source}) => {
    const value = canCheck ? results[reviewKey(slot,source)] : undefined;
    const latest = value && 'report' in value ? value : undefined;
    const phase = value && 'phase' in value ? value.phase : undefined;
    const previous = phase ? undefined : visible.find(r => r.slot === slot);
    const historyGap = !phase && !(value && 'error' in value) && !!inspectionHistory(latest?.report ?? previous,priorReports).gap;
    return {slot, hash:source.snapshotHash, fresh:latest?.report, hasSupplement:pendingHistory, trial:notes[reviewKey(slot,source)]?.note?.outcome,
      previous, historyGap, preview:webCheck(slot),
      assistantIssue:reported.some(item => item.slot === slot),
      inventory:latest?.testInventory ?? testInventory, waiting:phase === 'waiting', checking:phase === 'checking',
      error:value && 'error' in value ? value.error : undefined};
  }) : [];
  const checked = result && 'report' in result ? result : undefined;
  const phase = result && 'phase' in result ? result.phase : undefined;
  const checkError = result && 'error' in result ? result.error : undefined;
  // 首屏、结论和明细必须使用同一份报告。采用前的验收只供回看，不能代替复验。
  const copyReview = changed && choice && target ? beforeAdoption(results,choice,target) : undefined;
  const report = checked?.report ?? copyReview ?? visible.find(r => r.slot === choice);
  const inventory = checked?.testInventory ?? testInventory;
  const eligible = !!status && (!state || changed);
  const running = pending === 'check' || pending === 'both';
  // 等本次验收收齐后再读取当前版的补测，避免两个请求抢占同一个工作区。
  const mayLoad = eligible && !checkError && !running;
  const offerTests = mayLoad && inventory?.status === 'missing';
  const checkPage = mayLoad && !!(report?.checks.some(item => item.id.startsWith('jobs-')) ||
    source && (baseline?.progress || baseline?.staleList));
  const {tests, page, busy:checking} = useProjectTests(base, choice, target?.snapshotHash, offerTests, checkPage, onBusy,
    key + (checked?.report.checkedAt ?? ''));
  const staleTests = tests.state.status === 'done' &&
    (tests.state.snapshotHash !== target?.snapshotHash || tests.state.extra !== inventory?.missingCount);
  const projectReport = !staleTests && tests.state.status === 'done' ? tests.state.report : undefined;
  const supplemented = !!projectReport;
  const facts = {slot:choice ?? '', hash:target?.snapshotHash ?? '', local:report, inventory,
    python:offerTests ? tests.state : undefined, page:page?.state};
  const followUp = eligible && (!changed || !!checked) && !running && !checking && !checkError && target && (target.mode === 'pair' || source?.applied)
    ? followUpResult({...facts,source,baseline}) : undefined;
  // 旧版记录可能只有本轮通过项，仍需核对上次失败的文件和操作是否真的测到了。
  const unresolved = followUp?.pending || !!inspectionHistory(report,priorReports).gap;
  const verdict = resultVerdict({...facts,review,caution,applied:changed,pendingFollowUp:unresolved,trialIssue,preview:webCheck(choice),
    assistantIssue:chosenIssue});
  const items = checkError || running || checking ? [] : repairItems(changed && !checked ? undefined : report, verdict.repair,
    review === 'changes' ? findings : undefined, trialIssue ? note.detail : undefined);
  const repair = useRepairDraft({taskId, projectId, choice, target, version:key, items, remaining,
    applied:changed, mergeCommit:status?.receipt?.mergeCommit}, () => setError(''));
  const {writing, canEdit, canRepair, draft, notice, startEditing} = repair;
  // 有本人填写的问题时，修复入口留在反馈旁边，避免同一操作在一页出现三次。
  const repairHere = trialIssue && !checkError && canEdit && !!note.detail.trim();
  const working = disabled || !!pending || checking || summarizing;
  const adoption = useResultAdoption({taskId, status, working, writing, lock, live, update, setError, clearChecks:() => save({})});
  const {preview, syncing, editStale, readAgain, closePreview} = adoption;
  const busy = working || (syncing && !writing);
  // 首屏和预览下方都可以进入确认页。焦点跟着操作走，翻看网页不会触发任何写入。
  const returnToGuide = useRef(false);
  useEffect(() => {
    const confirm = writing || !!preview;
    if (!confirm && !returnToGuide.current) return;
    const panel = confirm ? editor.current : overview.current;
    if (!panel) return;
    panel.focus({preventScroll:true});
    panel.scrollIntoView({block:'start'});
    returnToGuide.current = confirm;
  }, [writing, preview]);
  function choose(slot:string, showReport = false) {
    if (busy) return;
    // 单人、双人和已采用记录也能直达本版明细，只有未采用的 A/B 任务允许切换方案。
    if (pair ? !choices.some(item=>item.slot === slot) : !showReport || choice !== slot) return;
    if (pair && selected !== slot) {
      select(slot);
      setError('');
      repair.reset();
    }
    // 等选中的检查报告渲染完再展开，不能把焦点移到上一个方案的报告。
    if (showReport) requestAnimationFrame(() => {
      const row = details.current;
      if (row?.dataset.slot !== slot) return;
      row.open = true;
      row.querySelector('summary')?.focus({preventScroll:true});
      row.scrollIntoView({block:'center'});
    });
  }
  const canNote = !!status && !state && !later && !writing && !preview && !!(pair || target);
  function openFeedback(slot:string) {
    if (!canNote || busy || !choices.some(item => item.slot === slot)) return;
    choose(slot);
    // 等选中的方案渲染完再定位，不能把 B 的反馈焦点交给 A。
    requestAnimationFrame(() => {
      const panel = feedback.current;
      if (panel?.dataset.slot !== slot) return;
      panel.focus({preventScroll:true});
      panel.scrollIntoView({block:'center'});
    });
  }
  const links:TrialLinks = {slots:choices.map(c => c.slot),issues,open:canNote && !busy ? openFeedback : undefined,
    cautions:pair ? running ? choices.map(c => c.slot) : previewCautions(inputs) : undefined,
    assistantIssues:reported.map(item => item.slot),
    refreshLoss:[repair.unsaved && '未保存的修改要求', Object.keys(results).length > 0 && '本次验收结果'].filter(Boolean).join('和'),
    history:state, applied:changed && shown.length === 1 ? shown[0].slot : undefined,
    selected:!state && target ? choice : undefined};
  async function request(action: NonNullable<typeof pending>, checkSlot?:string) {
    const verifying = action === 'check' || action === 'both';
    if ((verifying && !canCheck) || (action === 'both' && !pair)) return;
    if (busy || lock.current || syncing || editStale || !status || (state && !changed)) return;
    // 对比中只补验缺少结果的那版。这个参数仅用于读取检查，不能选版或改变写入目标。
    const remainingCheck = action === 'check' && pair && !choice && checkSlot
      ? choices.find(item => item.slot === checkSlot) : undefined;
    if (action !== 'both' && !remainingCheck && (!choice || !target)) return;
    if (checkError && !changed && !verifying) return;
    if (action === 'confirm' && !readyToConfirm(preview)) {
      closePreview(); setError('预览时间到了，请重新核对文件。'); return;
    }
    lock.current = true;
    wait(action);
    onBusy(true);
    setError('');
    try {
      if (verifying) {
        const controller = new AbortController();
        runningCheck.current = controller;
        const options = action === 'both' ? [...choices].sort((a,b) => a.slot.localeCompare(b.slot))
          : remainingCheck ? [remainingCheck] : choice && target ? [{slot:choice,target}] : [];
        await checkVersions(options, controller.signal, ({slot,target:source},value) => {
          if (live.current) save(values => ({...values, [reviewKey(slot,source,state)]:value}));
        });
      } else if (!choice || !target) return;
      else if (action === 'continue') {
        const id = await repair.submit();
        if (live.current && id) openTask(id);
      } else if (action === 'preview') await adoption.previewChange(choice,target);
      else await adoption.confirm(choice,target);
    } catch (reason) {
      if (!live.current) return;
      closePreview();
      setError(reason instanceof Error ? reason.message : '没能完成这次操作。');
    } finally {
      runningCheck.current = null;
      lock.current = false;
      if (live.current) wait(undefined);
      onBusy(false);
    }
  }
  // 建议和验收按钮共用一份状态。读写记录或切换版本时，预览始终留在原位置。
  function changeFor(slot:string) {
    const match = shown.find(item => item.slot === slot);
    if (!match) return;
    if (!competition) return brief;
    const last = competitionChange(competition,match);
    return last && <ChangeLine key={last.id} changes={last} slot={slot} hideSlot/>;
  }
  const guide: GuideProps | undefined = status && (state || pair || target) && !writing && !preview && (!later || state) ? {
    state, receipt:status.receipt, slot:choice, verified:!!checked, checking:running || checking, failed:!!checkError, checkError,
    canCheck, repair:draft, deleted:hasDeletion, verdict, inputs, changeFor,
    trialIssue, previewIssue:!!webCheck(choice), assistantIssue:chosenIssue,
    hash:target?.snapshotHash, current:report, copyReviewed:!!copyReview, priorReports, onFeedback:links.open,
    hasBoard:!!previewEvidence && !!children, previewing:pending === 'preview',
    check:canCheck && eligible ? slot => void request(!choice && pair && !slot ? 'both' : 'check', slot) : undefined,
    previewChange:target && choice && (changed || !checkError) ? () => void request('preview') : undefined,
    operationError:!!error, refresh:state === 'interrupted' || error ? readAgain : undefined,
    editAgain:!state && !!choice && target && canEdit && !draft && !repairHere && !checkError && !error && !trialIssue &&
      !running && !checking ? startEditing : undefined,
    prepare:canRepair && !repairHere ? startEditing : undefined, choose, disabled:busy,
  } : undefined;
  const primary = guide && guideAction(guide);
  function layout(content: ReactNode, decision?: ReactNode) {
    const initialFailure = !status && !error && !!brief && report?.checks.find(item => item.status === 'fail');
    const upFront = !!preview || writing || !!later || !!state || !!error;
    // 修复前后只展示对应的网页。保持本轮组件挂载，草稿、验收与已生成的总结仍留在内存中。
    return <>
      {!comparingRepair && <div className="delivery-overview" id="result-overview" ref={overview} tabIndex={-1}>
      {guide ? <ResultGuide {...guide}/>
        : !state && !writing && !preview && <>
          {competition ? <ComparisonChanges competition={competition} choices={shown}/> : brief}
          {initialFailure && <p className="warning">本机检查中，「{initialFailure.label}」没通过。</p>}
        </>}
      {guide && !state && !error && notice && <p className="warning" role="status">{notice}</p>}
      {!writing && !preview && <ResultFiles taskId={taskId} projectId={projectId} competition={competition}
        state={status && !error ? state : 'unknown'} disabled={busy} archiveHash={archiveHash}
        slots={shown.filter(item=>item.target.taskId === taskId).map(item=>item.slot)}/>}
      {upFront && decision}
      {error && <p role="alert" className="warning">{error}</p>}
      </div>}
      {status && !state && (pair || target) &&
        <TaskSummary taskId={taskId} choices={shown} inputs={inputs} selected={choice} reviewed={!!review}
          previewEvidence={previewEvidence} disabled={busy} onFeedback={links.open}
          unavailable={!!comparingRepair || later || writing || !!preview || !!error || running || checking || !!checkError || (disabled && !summarizing)}
          warning={verdict.tone === 'warn' || !!unresolved || draft}
          onBusy={value => {setSummarizing(value); onBusy(value);}}/>}
      {!comparingRepair && followUp && !error && !writing && !preview && (!later || changed) && <RepairFollowUp result={followUp}
        disabled={busy} openSource={source?.sourceTaskId ? () => openTask(source.sourceTaskId!) : undefined}/>}
      {typeof children === 'function' ? children(links) : children}
      {!comparingRepair && <div id="result-review" tabIndex={-1}>{content}{!upFront && decision}</div>}
      {!comparingRepair && afterReview?.(links)}
    </>;
  }
  if (!status && !error) return layout(<p className="quiet" role="status">正在查看原项目的修改记录，确认下一步…</p>);
  if (status && !state && !choices.length) return layout(<p className="quiet" role="status">
    暂时没有能直接验收的版本。可在下方展开代码和执行记录，核对每版的改动。
  </p>);
  const checks = eligible && !writing && !preview && (!later || changed) && <>
      {pair && <ReviewPicker selected={selected} disabled={busy} inputs={inputs} hasOverview={!!guide && !error} guideAction={primary}
        selectionAbove={!!guide?.choose && !guide.hasBoard}
        start={canCheck ? () => void request('both') : undefined}
        choose={choose}/>}
      {pair && !choice && !running && visible.length > 0 && !inputs.some(item => item.fresh || item.error) &&
        <details className="result-version"><summary>展开上次的检查明细</summary>
          <CheckReport reports={visible} priorReports={priorReports} testInventory={testInventory} overview/>
        </details>}
      {canNote && choice && target && <div key={key} ref={feedback} tabIndex={-1} data-slot={choice}>
        <TrialFeedback slot={choice} note={note} persistence={draftNote?.persistence} disabled={busy}
          onChange={value => {
            if (busy || !key || target.taskId !== taskId || !target.snapshotHash) return;
            const next = saveTrialDraft(projectId,key,value);
            setNotes(all => ({...all,[key]:next}));
          }}
          onRepair={repairHere || (!draft && !checkError && canEdit) ? startEditing : undefined}/>
      </div>}
      {choice && target && <ReviewSummary slot={choice} applied={changed} guideAction={primary} local={report} copyReviewed={!!copyReview} verified={!!checked} detailsRef={details}
        previous={priorReports?.find(r => r.slot === choice)} disabled={busy} checking={phase === 'checking'} waiting={phase === 'waiting'}
        error={checkError} inventory={inventory} supplemented={supplemented} verdict={verdict}
        start={canCheck ? () => void request('check') : undefined}>
        {(offerTests || page) && <ProjectTests embedded key={key + report?.checkedAt} slot={choice}
          state={offerTests ? staleTests ? {status:'stale'} : tests.state : undefined} page={page} disabled={busy} missing={inventory?.missingCount ?? 0}
          confirm={tests.confirm} refresh={tests.refresh}/>}
      </ReviewSummary>}
    </>;
  // 已采用或已撤销时，首屏记录就是唯一的状态栏。撤销仍需预览及单独确认。
  const decision = (state || (error && status)) && !writing && !preview ? null :
    <section className="result-panel" aria-label="处理这次修改" ref={editor} tabIndex={-1}>
    {!status ? <button className="secondary" disabled={busy} onClick={readAgain}>重新查看</button>
      : preview ? <ConfirmResult key={preview.id} preview={preview} caution={caution || review === 'changes' || review === 'uncertain'}
        busy={busy} confirming={pending === 'confirm'} pageCheck={pageOutcome(page?.state)} trialIssue={trialIssue} webpage={webCheck(choice)}
        verified={!!checked} verdict={verdict} local={report} review={review} assistantIssue={chosenIssue}
        unchecked={unresolved || report?.checks.some(item => item.status === 'fail' || item.unverified)}
        incomplete={inventory && inventory.status !== 'complete' && !supplemented} projectReport={projectReport}
        close={closePreview} confirm={() => void request('confirm')} retry={() => void request('preview')}/>
      : later && !state ? <div className="result-bar"><p role="status">已在本机收起操作，任务列表里的状态不变。你可以随时回来决定。</p>
        <button className="secondary" disabled={busy} onClick={() => postpone(false)}>再看看</button></div>
      : writing ? <RepairEditor {...repair.editor} slot={choice!} busy={busy} stale={editStale}
          syncing={syncing || repair.lookingUp} pending={pending === 'continue'}
          close={() => { repair.close(); if (editStale) readAgain(); }} save={() => void request('continue')}/>
      : !target ? <div className="result-bar result-other-actions"><a href="#result-overview">返回两版结果 ↑</a>
        <button className="result-skip" disabled={busy} onClick={() => postpone(true)}>稍后决定</button></div>
      : <div className="result-bar result-other-actions">
        <a href="#result-overview">返回方案 {choice} 的结果 ↑</a>
        <div className="result-buttons">
          {repairHere ? <button className="secondary" disabled={busy} onClick={() => openFeedback(selected)}>回到试用反馈</button>
            : canEdit && primary !== 'repair' && !guide?.editAgain && <button className={draft ? 'primary' : 'secondary'} disabled={busy || !!checkError} onClick={startEditing}>
              {draft ? '准备修复' : '接着改'}</button>}
          {primary !== 'preview' && <button className="secondary" disabled={busy || !!checkError} onClick={() => void request('preview')}>
            {pending === 'preview' ? '正在核对文件…' : '预览采用方案 ' + choice + ' 的改动'}</button>}
          <button className="result-skip" disabled={busy} onClick={() => postpone(true)}>稍后决定</button>
        </div>
      </div>}
    </section>;
  return layout(checks, decision);
}
