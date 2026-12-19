import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { AppliedRepair, FollowUpSource } from '../shared/follow-up';
import { ChangeLine } from './result-brief';
import { reportedFailure } from './change-note';
import { canResumeReview, canResumeWriter, pairActive, pairModelRetry, pairSaveConflict, pairSaveIssue, pairStages, soloWritten, type PairReview, type PairRound, type PairRun } from '../shared/pair';
import { ResumeReview } from './resume-review';
import { ResumeWriter } from './resume-writer';
import type { ChatModelPreferences } from './chat-model-preferences';
import { executionIssue, pairIssue } from './execution-issue';
import { PairStart, SoloStart } from './manual-approval';
import { Glyph } from './workspace-art';
import { api } from './api';
import { parsePatch } from './file-changes';
import { fileStatus } from './review';
import type { PreviewSource } from '../shared/preview';
import { staticPage, type StaticPage } from './preview-document';
import { PreviewFrame } from './preview-frame';
import { TrialButton } from './trial-dialog';
import { ResultActions, type TrialLinks } from './result-actions';
import { ArchiveLink } from './result-files';
import type { TestInventory } from '../shared/test-inventory';
import { TestCoverage } from './test-coverage';
import { Elapsed, ProgressGuide, ProgressSync, StopPending } from './task-progress';
import { PairActivity, SavedRounds, currentActivity } from './pair-activity';
import './pair.css';

type PairProps = {
  unavailable?: boolean;
  syncedAt?: number;
  chatModels?: ChatModelPreferences;
  remaining?: number;
  solo?: boolean;
  projectId: string;
  testInventory?: TestInventory;
  taskId: string; pair: PairRun | null; refresh: () => void; disabled: boolean;
  workspace: string; onBusy?: (busy: boolean) => void;
  onStarted?: (receipt: {pair: PairRun}) => void;
  openTask: (id: string) => void;
  continuation?: FollowUpSource;
  appliedRepair?: AppliedRepair;
};

function PairFolder({path}: {path: string}) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      setMessage('已复制');
    } catch {
      setMessage('复制失败，请选中路径手动复制');
    }
  }
  return <div className="pair-folder">
    <div><strong>A 的项目副本</strong><code>{path}</code></div>
    {message && <span role="status">{message}</span>}
    <button className="secondary" type="button" onClick={copy}>复制路径</button>
  </div>;
}

function ReviewNotes({review}: {review: PairReview}) {
  return <div className="pair-review">
    <p className="task-prose">{review.summary}</p>
    {review.findings.map(({file, problem, fix}, i) => <div key={i} className="pair-finding">
      <code>{file}</code>
      <p>{problem}</p>
      <p>建议处理方式 · {fix}</p>
    </div>)}
  </div>;
}

function FileChanges({files}: Pick<PairRound, 'files'>) {
  const [selected, select] = useState('');
  const file = files.find(item => item.path === selected) ?? files[0];
  const patch = parsePatch(file.patch);
  return <>
    <div className="diff-toolbar">
      <label>文件<select value={file.path} onChange={e => select(e.target.value)}>
        {files.map(item => <option key={item.path} value={item.path}>{fileStatus(item.status)} · {item.path}</option>)}
      </select></label>
      {patch.inHunk && !file.truncated && <div className="diff-counts">
        <span className="run-passed">+{patch.added}</span><span className="run-issue">−{patch.removed}</span>
      </div>}
    </div>
    <div className="diff-pane">
      {patch.inHunk ? <pre key={file.path} tabIndex={0} aria-label={file.path + ' 的代码差异'}>
        {patch.lines.map(({text, kind}, i) => <span className={kind} key={i}>{text}{i < patch.lines.length - 1 && '\n'}</span>)}
      </pre> : <p className="diff-empty">{file.patch || '没有可显示的文本差异'}</p>}
      {file.truncated && <p className="diff-limit">预览不完整，请查看副本中的文件。</p>}
    </div>
  </>;
}

function DownloadChanges({taskId, hash, draft}: {taskId: string; hash: string; draft?: boolean}) {
  return <div className="pair-download">
    <ArchiveLink key={hash} taskId={taskId} hash={hash} draft={draft}/>
  </div>;
}

function RoundDetails({round, taskId, number, history}: {
  round: PairRound; taskId: string; number: number; history: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <details className="task-extra" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{history ? (number === 1 ? '首轮修改' : '修复记录') + (round.review ? '和审查意见' : '') : 'A 的修改说明与代码差异'} · {round.files.length} 个文件</summary>
    {open && <div className="pair-round">
      {history && round.review && <ReviewNotes review={round.review}/>}
      {round.exitTimedOut && <p className="quiet">A 回复后进程收尾超时。工作台已核对这版文件，没有重复调用 A。</p>}
      {round.summary && <p className="task-prose">{round.summary}</p>}
      {history && round.archiveHash && <DownloadChanges taskId={taskId} hash={round.archiveHash}/>}
      {round.files.length > 0 && <FileChanges files={round.files}/>}
      <p className="quiet">记录的是本轮结束时相对原项目的改动 · 快照 <code title={round.snapshotHash}>{round.snapshotHash.slice(0, 12)}</code></p>
    </div>}
  </details>;
}

function modelName(binding: PairRun['writer']) {
  return [binding.agentId, binding.model || 'CLI 默认模型', binding.reasoningEffort].filter(Boolean).join(' · ');
}

function pairError(pair: PairRun) {
  const issue = pair.stage === 'failed' && executionIssue(pair.error, pair.writer.model, pair.reviewer?.model);
  if (issue) return issue;
  const message = pairIssue(pair.error ?? '');
  return pair.mode === 'solo' ? message.replace('协作尚未结束','修改尚未结束') : message;
}

function previewHint(page: StaticPage) {
  if (page.projectTrial) return '「试试筛选」用 6 条示例。点「运行看看」并确认后，用模拟数据运行项目副本。';
  if (page.trial?.jobsDemo) return '点「试试筛选」，用 6 条示例任务试试搜索和筛选。';
  if (page.trial) return '点「试用网页」试试按钮和输入框。关闭后会清空试用内容。';
  return '这里只能看布局和配色。要试按钮和输入框，请运行项目副本。';
}

export function PairPreviewContent({page, busy, loading, error, reviewable, toggle, history}: {
  history?: TrialLinks['history'];
  page?: StaticPage; busy: boolean; loading: boolean; error: string; reviewable: boolean; toggle: () => void;
}) {
  const contentId = useId();
  return <section className="pair-preview" aria-label="修改结果预览">
    <div className="pair-preview-tools">
      <button type="button" className={page || reviewable ? 'secondary' : 'primary'} disabled={busy || loading}
        aria-expanded={!!page} aria-controls={contentId} onClick={toggle}>
        {loading ? '正在核对文件…' : page ? '收起预览' : error ? '重新预览' : '预览修改结果'}
      </button>
      {!error && <span>{history && '这里预览的是任务副本，原项目现在的样子可能不同。'}
        {page ? previewHint(page) : !history && '先看看改完的页面，不改原项目，也不用 AI 额度。'}</span>}
      {page?.trial && <TrialButton slot="A" page={page} disabled={busy}/>}
      {page && reviewable && (!history || history === 'merged') &&
        <a href="#result-review" className="preview-review-link">看检查结果</a>}
    </div>
    <div id={contentId} aria-busy={loading}>
      {error && <p className="warning" role="alert">{error}</p>}
      {page && <PreviewFrame page={page} slot="A"/>}
      {page?.limited && !page.trial && <p className="quiet">这里只显示了部分内容，运行项目后可能会有不同。</p>}
    </div>
  </section>;
}

function PairPreview({pair, hash, busy, reviewable, history}: {
  pair: PairRun; hash: string; busy: boolean; reviewable: boolean; history?: TrialLinks['history'];
}) {
  const [page, setPage] = useState<StaticPage>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function open() {
    if (pending.current || busy) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(30000);
    pending.current = controller;
    setError('');
    setLoading(true);
    try {
      const {item} = await api<{item: PreviewSource}>('/tasks/' + encodeURIComponent(pair.taskId) + '/pair/preview',
        undefined, AbortSignal.any([controller.signal, timeout]));
      if (controller.signal.aborted) return;
      if (item.candidateId !== pair.id || item.executionId !== pair.id || item.slot !== 'A' || item.snapshotHash !== hash) {
        throw Error('协作记录已更新，请重新打开任务。');
      }
      setPage(staticPage(item, true));
    } catch (reason) {
      if (!controller.signal.aborted) setError(timeout.aborted ? '等待预览超时，请重新预览。'
        : reason instanceof Error ? reason.message : '无法读取网页。');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  return <PairPreviewContent page={page} busy={busy} loading={loading} error={error} reviewable={reviewable} history={history}
    toggle={() => page ? setPage(undefined) : void open()}/>;
}

function PairNextStep({pair, activity, folderSection}: {
  pair: PairRun; activity: ReturnType<typeof currentActivity>; folderSection?: string;
}) {
  if (pair.reviewAttempts?.length && (pair.stage === 'reviewing' || pair.stage === 'rechecking')) {
    return <>这次只让 B 检查已保存的改动。工作台核对文件后，由你决定要不要再改。</>;
  }
  if (pair.writerAttempts?.length && (pair.stage === 'reviewing' || pair.stage === 'rechecking')) {
    if (activity?.step === 'verify') return <>核对文件后就会停下来，由你决定要不要再改。</>;
    return <>B 检查完就会停下来。发现问题后，由你决定要不要再改。</>;
  }
  if (activity?.step === 'baseline') return <>确认副本和上次的记录一致后，A 会接着修改。</>;
  if (activity?.step === 'local') {
    if (pair.mode === 'solo') return <>本机检查结束后，你可以查看结果，再决定是否采用。</>;
    if (pair.stage === 'repairing') return <>有新改动才会交给 B 复查。文件没变就保留首轮意见。</>;
    return <>确认副本里有可检查的改动后，工作台会交给 B 检查。</>;
  }
  if (activity?.step === 'verify') return pair.stage === 'rechecking' ? <>核对完成后，工作台会把结果交给你，不再自动修改。</>
    : <>文件一致且发现明确问题时，A 最多再改一次。其余情况会停下来，等你核对结果。</>;
  switch (pair.stage) {
    case 'writing': return pair.mode === 'solo' ? <>A 改完副本后，工作台会在本机检查。是否采用由你决定。</>
      : <>A 改完副本后，工作台先在本机检查，有可检查的改动再交给 B。</>;
    case 'reviewing': return <>B 回复后，工作台会核对文件。发现明确问题时，A 最多再改一次。</>;
    case 'repairing': return <>这是最后一轮。工作台先检查修复版，有新改动再交给 B 复查。</>;
    case 'rechecking': return <>检查结束后，两位助手会停下来，等你决定。</>;
    case 'cancelling': return <>已经改过的文件会留在副本里。</>;
    case 'written':
    case 'passed':
    case 'attention':
      return <>还没有完整的检查结果，请先核对修改记录。</>;
    default: return <>
      {pair.rounds.length ? <>保留了 {pair.rounds.length} 轮修改记录。{pair.mode !== 'solo' && !pair.rounds.at(-1)?.review
        ? '这版还没有保存检查意见。' : '检查没有全部完成。'}</>
        : '还没有保存下来的修改记录。未完成的改动可能只在 A 的副本里。'}
      暂时不能直接继续。{folderSection && '请展开「' + folderSection + '」，'}先核对 A 的副本。
    </>;
  }
}

function progressTitle(pair:PairRun, activity:ReturnType<typeof currentActivity>) {
  const {stage} = pair;
  if (pair.savePending) return '最后的结果还没保存';
  if (activity?.step === 'baseline') return '正在核对上一版的问题';
  if (activity?.step === 'local') return stage === 'repairing' ? '工作台正在检查修复版' : '工作台正在检查 A 的副本';
  if (activity?.step === 'verify') return '正在核对 B 检查过的文件';
  if (pair.reviewAttempts?.length && (stage === 'reviewing' || stage === 'rechecking')) return 'B 正在继续检查已保存的改动';
  if (pair.writerAttempts?.length && stage === 'writing') return 'A 正在接着修改';
  if (pair.writerAttempts?.length && stage === 'repairing') return 'A 正在接着修复';
  if (pair.mode === 'solo' && stage === 'interrupted') return '单人修改中断';
  return pairStages[stage];
}

export function PairProgress({pair, projectId, workspace, busy, stopping, syncedAt, cancel, openTask, onBusy, testInventory, remaining, continuation, resume}: {
  resume?: ReactNode;
  stopping: boolean;
  syncedAt?: number;
  continuation?: PairProps['continuation'];
  remaining?: number;
  testInventory?: TestInventory;
  projectId: string;
  pair: PairRun; workspace: string; busy: boolean; cancel: () => void; openTask: PairProps['openTask']; onBusy: (busy: boolean) => void;
}) {
  const {stage, rounds} = pair;
  const active = pairActive(stage);
  // 停止请求还在路上时，上一份记录可能仍是执行中。此时不预告自动修复，也不声称已停止。
  const requestingStop = active && stopping && stage !== 'cancelling';
  const running = active && !requestingStop && stage !== 'cancelling';
  const resumed = !!pair.reviewAttempts?.length;
  const continued = !!pair.writerAttempts?.length;
  const solo = pair.mode === 'solo';
  const historyLabel = solo ? '查看修改经过和项目副本' : '查看协作经过和项目副本';
  const activity = currentActivity(pair);
  const delivered = soloWritten(pair);
  const final = solo ? delivered : stage === 'passed' || stage === 'attention';
  const latest = rounds.at(-1);
  const review = latest?.review;
  const preview = !!(!active && !pair.savePending && pair.finishedAt && !canResumeWriter(pair) && latest?.files.some(file =>
    file.status !== 'deleted' && /\.(?:html?|css)$/i.test(file.path)));
  const concern = final && review && review.verdict !== 'pass' ? review : undefined;
  const ready = final && (review || delivered) && latest;
  const brief = ready && <>
    <ChangeLine key={pair.id + ready.snapshotHash} changes={ready} revised={rounds.length > 1}/>
    {solo && <p className="quiet">没有第二位助手复核。</p>}
    {concern && <div className="pair-concern">
      <strong>{concern.verdict === 'changes' ? 'B 发现 ' + concern.findings.length + ' 个问题' : 'B 还有疑问'}</strong>
      <p>{concern.findings[0]?.problem || concern.summary}</p>
    </div>}
    {review && (!concern || concern.findings.length > 0) && <details className="task-extra">
      <summary>{concern ? '查看 B 的完整意见和修复建议' : 'B 没发现明显问题 · 看看 B 怎么说'}</summary>
      <ReviewNotes review={review}/>
    </details>}
  </>;
  const renderPage = (links?:TrialLinks) => preview && latest &&
    <PairPreview key={pair.id + latest.snapshotHash} pair={pair} hash={latest.snapshotHash} busy={busy}
      history={links?.history} reviewable={final && (!!review || delivered)}/>;
  const guide = active ? running ? 'working' : 'stopping'
    : !final || stage === 'attention' ? 'attention' : 'next';
  const elapsed = <Elapsed execution={pair} label={resumed ? '本次检查用时' : continued ? '本次用时' : undefined}/>;
  return <>
    <section className="studio-progress pair-progress" aria-label={solo ? '单人修改进度' : '双人协作进度'} data-stage={stage}>
      {ready ? <div className="pair-finished">
        <span>{solo ? '单人修改已完成' : '双人协作 · A 修改，B 复核'}</span>
        {elapsed}
      </div> : <div className="live-heading">
        <h3 role="status">{requestingStop ? '正在请求停止' : progressTitle(pair,activity)}</h3>
        {elapsed}
        {active && <button type="button" className="secondary" disabled={busy || !running} onClick={cancel}>
          {!running ? '正在停止…' : solo ? '停止本次任务' : '停止协作'}
        </button>}
      </div>}
      {running && <ProgressSync syncedAt={syncedAt} activityAt={activity?.updatedAt}/>}
      {active && (requestingStop ? <StopPending/> : <ProgressGuide state={guide}>
        <PairNextStep pair={pair} activity={activity}/>
      </ProgressGuide>)}
      {running && <PairActivity pair={pair} activity={activity}/>}
      {(pair.savePending || pair.error) && <p className="warning" role="alert">
        {pair.savePending ? (pair.saveConflict ? pairSaveConflict : pairSaveIssue) : pairError(pair)}
      </p>}
      {latest?.exitTimedOut && stage !== 'repairing' &&
        <p className="quiet">A 回复后退出得有点慢。工作台已核对这轮文件，没有因为超时重做。</p>}
      {!active && !ready && (resume ?? <ProgressGuide state={guide}>
        <PairNextStep pair={pair} activity={activity} folderSection={workspace ? historyLabel : undefined}/>
      </ProgressGuide>)}
      {running && <p className="live-return">原项目不会自动改动。保留这个标签页，结束后可从右上角的通知回来查看。</p>}
      {ready && latest ? <ResultActions brief={brief} taskId={pair.taskId} openTask={openTask} disabled={busy} remaining={remaining}
        source={continuation} baseline={pair.followUp} assistantIssue={!!reportedFailure(latest.summary)}
        testInventory={testInventory} findings={review?.findings} deleted={latest.files.some(file => file.status === 'deleted')}
        projectId={projectId} archiveHash={latest.archiveHash} reports={latest.localReport ? [latest.localReport] : []} review={review?.verdict}
        priorReports={rounds.length > 1 && rounds[0].localReport ? [rounds[0].localReport] : []}
        onBusy={onBusy} caution={stage === 'attention'} choices={[{slot: 'A', target: {
          taskId: pair.taskId, candidateId: pair.id, executionId: pair.id, snapshotHash: latest.snapshotHash, mode: 'pair',
        }}]}>{renderPage}</ResultActions> : renderPage()}
      <details className="task-extra"><summary>{active ? '查看使用的模型' : ready ? (solo ? '查看修改经过' : '查看协作经过') : historyLabel}</summary>
        {!active && <SavedRounds pair={pair}/>}
        <div className="pair-models"><span>A · {modelName(pair.writer)}</span>{pair.reviewer && <span>B · {modelName(pair.reviewer)}</span>}</div>
        {!ready && final && latest?.archiveHash && <DownloadChanges taskId={pair.taskId} hash={latest.archiveHash}/>}
        {!active && !ready && workspace && <PairFolder path={workspace}/>}
      </details>
    </section>
    {rounds.slice().reverse().map((round, index) =>
      <RoundDetails key={rounds.length - index} round={round} taskId={pair.taskId} number={rounds.length - index} history={index > 0 || !final}/>)}
  </>;
}

type PairAction = 'start' | 'cancel' | 'resume-review' | 'resume-writer';

function RetryResultSave({refresh, disabled, conflict}: Pick<PairProps,'refresh'|'disabled'> & {conflict:boolean}) {
  const [status, setStatus] = useState<'saving' | 'pending'>();
  async function retry() {
    if (disabled || status === 'saving') return;
    setStatus('saving');
    // 读取当前任务时服务端会核对同一轮的记录并补存。成功后父组件改为显示最终结果。
    try { await refresh(); }
    finally { setStatus('pending'); }
  }
  return <div className="task-actions">
    <button className="secondary" type="button" onClick={retry} disabled={disabled || status === 'saving'}>
      {conflict ? (status === 'saving' ? '正在核对…' : '恢复后重新核对')
        : (status === 'saving' ? '正在保存…' : '重试保存结果')}
    </button>
    {status === 'pending' && !disabled
      ? <span role="status">{conflict ? '仍无法核对原记录，未覆盖已有文件。' : '还没能保存，请检查空间和文件夹的写入权限。'}</span>
      : <span>{conflict ? '核对通过后会保存这次结果，不用 AI 额度。' : '只补存这次结果，不用 AI 额度。'}</span>}
  </div>;
}

export function PairPanel({taskId, projectId, pair, refresh, disabled, unavailable, syncedAt, workspace, onBusy, onStarted, openTask,
  continuation, appliedRepair, testInventory, solo, remaining, chatModels}: PairProps) {
  const [pending, setPending] = useState<PairAction | 'result'>();
  const [draftRevision, setDraftRevision] = useState(0);
  const busy = !!pending;
  const [error, setError] = useState<{message: string; stage?: PairRun['stage']; runId?: string}>();
  const locked = useRef(false);
  // 不使用其他任务的进度、失败记录或重试参数。
  if (pair && pair.taskId !== taskId) {
    return <p className="warning" role="alert">这条执行记录和当前任务对不上，请重新打开任务。</p>;
  }
  // 刷新失败时还保留着上次的记录，不能继续计时，也不能把操作锁误报为停止请求。
  if (pair && unavailable && pairActive(pair.stage)) {
    const label = pair.mode === 'solo' ? '单人修改进度' : '协作进度';
    return <section className="studio-progress pair-progress" aria-label={label}>
      <h3 role="status">暂时无法更新{label}</h3>
      <p className="live-hint">重新读取成功后会自动更新，暂时无法确认助手的状态。</p>
    </section>;
  }
  // 连接中断时，旧的失败记录可能已经被别的标签页续跑。不要让用户据此重新发起请求。
  if (pair && unavailable && (pair.savePending || ['failed','interrupted','cancelled'].includes(pair.stage))) {
    return <section className="studio-progress pair-progress" aria-label="任务恢复">
      <h3 role="status">暂时无法核对这次任务的进度</h3>
      <p className="live-hint">{pair.savePending ? '上次读取时，结果还没保存。请保持工作台运行，重新读取后再核对。'
        : '请先重新读取任务，确认有没有新进展，避免重复调用 AI。'}</p>
    </section>;
  }
  const retry = pair && !pair.savePending && pairModelRetry(pair) ? pair : undefined;
  async function request(action: PairAction, body: unknown) {
    if (locked.current || disabled || unavailable || pair?.savePending) return;
    locked.current = true;
    setPending(action);
    onBusy?.(true);
    setError(undefined);
    try {
      const path = '/tasks/' + encodeURIComponent(taskId) + '/pair';
      const receipt = await api<{pair: PairRun}>(action === 'start' ? path : path + '/' + action, body);
      if (action !== 'cancel') onStarted?.(receipt);
    } catch (reason) {
      // 核对失败或回执丢失时，不能拿同一份过期草稿再次确认。
      if (action === 'resume-writer') setDraftRevision(value => value + 1);
      setError({message: reason instanceof Error ? reason.message : '无法更新任务进度。', stage: pair?.stage, runId: pair?.id});
    } finally {
      // 回执丢失时先核对后端状态，避免误以为没有启动。
      try { await refresh(); }
      finally {
        locked.current = false;
        setPending(undefined);
        onBusy?.(false);
      }
    }
  }
  const single = pair ? pair.mode === 'solo' : solo && !continuation;
  const presets = pair || continuation || appliedRepair ? undefined : chatModels;
  const message = error && error.stage === pair?.stage && error.runId === pair?.id &&
    <p className="warning" role="alert">{error.message}</p>;
  const resume = pair?.savePending ? <RetryResultSave key={pair.id + (pair.saveConflict ? '-conflict' : '')}
    conflict={!!pair.saveConflict} refresh={refresh} disabled={disabled || busy || !!unavailable}/>
    : !pair || unavailable ? undefined : canResumeReview(pair)
    ? <ResumeReview key={pair.id} pair={pair} busy={pending === 'resume-review'}
        disabled={disabled || busy} start={body => void request('resume-review', body)}/>
    : canResumeWriter(pair) ? <ResumeWriter key={pair.id + '-' + draftRevision} pair={pair} busy={pending === 'resume-writer'}
        disabled={disabled || busy} start={body => void request('resume-writer', body)}/> : undefined;
  return <section className="pair-panel" aria-label={single ? '单人修改' : '双人协作'}>
    {!resume && message}
    {retry && <TestCoverage inventory={testInventory} refresh={refresh}/>}
    {pair && !retry ? <PairProgress pair={pair} projectId={projectId} workspace={workspace} busy={busy || disabled} stopping={pending === 'cancel'} syncedAt={syncedAt} openTask={openTask}
      resume={resume && <>{resume}{message}</>}
      testInventory={testInventory} remaining={remaining} continuation={appliedRepair ?? continuation}
      onBusy={value => {setPending(value ? 'result' : undefined); onBusy?.(value);}} cancel={() => void request('cancel', {runId: pair.id})}/>
      : single ? <SoloStart key={retry?.id ?? 'initial'} busy={busy} disabled={disabled} retry={retry}
        chatModels={presets} start={body => void request('start', body)}/>
      : <PairStart key={retry?.id ?? 'initial'} busy={busy} disabled={disabled} retry={retry} chatModels={presets}
        start={body => void request('start', body)} continuation={continuation}/>}
    {!!pair?.writerAttempts?.length && <details className="task-extra">
      <summary>之前没完成的修改和备份 · {pair.writerAttempts.length} 次</summary>
      {pair.writerAttempts.slice().reverse().map(item => <div key={item.id}>
        <p>{new Date(item.finishedAt).toLocaleString('zh-CN')} · A · {modelName(item.writer)} · {item.stage === 'cancelled'
          ? '已停止' : item.stage === 'interrupted' ? '修改中断' : executionIssue(item.error, item.writer.model) ?? '修改未完成'}</p>
        {item.archiveHash ? <DownloadChanges taskId={pair.taskId} hash={item.archiveHash} draft/>
          : <p className="quiet">当时没有可备份的文件改动。</p>}
      </div>)}
    </details>}
    {!!pair?.reviewAttempts?.length && <details className="task-extra">
      <summary>之前没完成的检查 · {pair.reviewAttempts.length} 次</summary>
      {pair.reviewAttempts.map(item => <p key={item.id}>
        {new Date(item.finishedAt).toLocaleString('zh-CN')} · B · {modelName(item.reviewer)} · {item.stage === 'cancelled'
          ? '已停止' : item.stage === 'interrupted' ? '检查中断' : executionIssue(item.error, item.reviewer.model) ?? '没有收到完整的检查结果'}
      </p>)}
    </details>}
    {!!pair?.rejectedAttempts?.length && <details className="task-extra">
      <summary>之前没能启动的记录 · {pair.rejectedAttempts.length} 次</summary>
      {pair.rejectedAttempts.map(item => <p key={item.id}>
        {new Date(item.startedAt).toLocaleString('zh-CN')} · 账号用不了 A 选的 {item.writer.model}{single ? '。' : '，B 未启动。'}
      </p>)}
    </details>}
  </section>;
}
