import { useEffect, useRef, useState } from 'react';
import type { Competition } from '../server/competition-store';
import type { ProjectTrialTarget } from '../shared/project-trial';
import type { PreviewItem } from '../shared/preview';
import type { MergePreview, MergeReceipt } from '../shared/merge';
import { hasFailures, notVerified, type LocalReport } from '../shared/local-checks';
import { CheckReport } from './check-report';
import type { TestInventory } from '../shared/test-inventory';
import { TestCoverage } from './test-coverage';
import { pageOutcome, ProjectTests, useProjectTests } from './project-tests';
import type { ProjectTestReport } from '../shared/project-tests';
import { manualTask } from './manual-task';
import { ChangeList } from './merge';
import { api } from './api';
import './result-actions.css';

type Option = {slot: string; target: ProjectTrialTarget};
type Status = {choice?: string; receipt?: MergeReceipt; target?: ProjectTrialTarget};
export type ResultTools = {
  testInventory?: TestInventory;
  projectId?: string;
  openTask: (id: string) => void;
  onBusy: (busy: boolean) => void;
  onRecorded?: () => void;
};
type Props = ResultTools & {
  taskId: string; choices: Option[]; disabled: boolean; caution?: boolean;
  reports?: LocalReport[]; priorReports?: LocalReport[]; review?: 'pass' | 'changes' | 'uncertain';
};

export function repairDraft(report: LocalReport) {
  const failures = report.checks.filter(c => c.status === 'fail');
  if (!failures.length) return '';
  const lines = failures.slice(0, 5).map((item, i) =>
    (i + 1) + '. ' + item.label + '。' + item.detail + (item.fix ? ' ' + item.fix : ''));
  return ['请先复现下面的问题，修好后再逐项检查。保留原来的业务逻辑和其他功能。', ...lines].join('\n').slice(0, 2000);
}

export function availableResults(record: Competition, items: PreviewItem[]): Option[] {
  if (!record.finishedAt || record.acceptance || record.history?.length || record.review || record.fusion) return [];
  return items.flatMap(({slot, candidateId, executionId, snapshotHash}) => {
    const candidate = record.candidates.find(c => c.id === candidateId && c.slot === slot);
    const last = candidate?.executions.at(-1);
    if (!snapshotHash || !last?.finishedAt || last.status !== 'succeeded' || last.id !== executionId || !last.files.length) return [];
    return [{slot, target: {mode: 'competition', taskId: record.taskId, candidateId, executionId, snapshotHash}}];
  });
}

function label(choice: string) { return '方案 ' + choice; }

export function ConfirmResult({preview, busy, caution, unchecked, incomplete, projectReport, pageCheck, close, confirm, retry}: {
  incomplete?: boolean;
  projectReport?: ProjectTestReport;
  pageCheck?: ReturnType<typeof pageOutcome>;
  preview: MergePreview; busy: boolean; caution?: boolean; unchecked?: boolean;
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
  const blocked = preview.conflicts.length > 0 || !preview.id || !preview.files.length;
  const deleted = preview.files.filter(f => f.status === 'deleted').length;
  return <div className="merge-panel result-check">
    <h4>{undo ? '撤销后，哪些文件会恢复？' : '用方案 ' + preview.choice + ' 会改哪些文件？'}</h4>
    <p>现在还没改文件。确认后会在这台电脑上保存一个新版本，之前的版本也会保留。不会上传。</p>
    {!undo && <p>{unchecked ? '自动检查还有问题，建议取消后先修好。' : caution ? 'B 检查后还有疑问，建议先接着改。' :
      projectReport?.failed ? '项目补测还有没通过的地方，建议取消后先修好。' :
      pageCheck === 'fail' ? '网页脚本检查没通过，建议取消后先修好。' :
      pageCheck === 'unknown' || pageCheck === 'unchecked' ? '网页脚本还没检查完，建议取消后先核实。' :
      projectReport?.skipped ? '项目补测跳过了部分测试，建议先核实。' :
      incomplete ? '项目测试可能没跑全。建议先补测，确认后再改原项目。' : '这里只核对文件，建议先试试功能。'}以后项目有了新改动，可能无法一键撤销。</p>}
    <ChangeList files={preview.files} checked/>
    <details className="result-version"><summary>查看项目版本</summary>
      <p>确认后会在本机的 <code>{preview.branch}</code> 分支创建一次 Git 提交。当前版本 <code>{preview.head}</code></p>
    </details>
    {blocked ? <div className="warning" role="alert">有些文件没能核对上。为保留你已有的改动，工作台停下了。
      <details><summary>查看原因</summary>{preview.conflicts.map((problem, i) => <p key={i}>{problem}</p>)}</details></div>
      : expired ? <p role="alert">预览时间到了，请再核对一遍文件。</p>
      : <label className="result-agree"><input type="checkbox" checked={agreed} disabled={busy} onChange={e => agree(e.target.checked)}/>
        我同意{undo ? '撤销这次修改' : '把' + label(preview.choice) + '写入原项目'}{deleted > 0 && '，包括删除上面标出的 ' + deleted + ' 个文件'}。</label>}
    <div className="result-buttons">
      {blocked || expired ? <button className="secondary" disabled={busy} onClick={retry}>重新核对</button> :
        <button className="primary" disabled={busy || !agreed} onClick={confirm}>
          {busy ? '正在处理…' : undo ? '确认撤销这次修改' : '确认修改原项目'}</button>}
      <button className="secondary" disabled={busy} onClick={close}>取消</button>
    </div>
  </div>;
}

export function ResultActions(props: Props) {
  const key = [props.taskId, ...props.choices.map(c => c.target.executionId + c.target.snapshotHash)].join('.');
  return <ResultPanel {...props} key={key} storageKey={'workspace.defer.' + key}/>;
}

function ResultPanel({taskId, projectId, choices, disabled, openTask, onBusy, onRecorded, storageKey, caution,
  reports = [], priorReports, review, testInventory}: Props & {storageKey: string}) {
  const base = '/tasks/' + encodeURIComponent(taskId);
  const [status, setStatus] = useState<Status>();
  const [revision, reload] = useState(0);
  const [selected, select] = useState(choices.length === 1 ? choices[0].slot : '');
  const [later, defer] = useState(() => {
    try { return localStorage.getItem(storageKey) === '1'; } catch { return false; }
  });
  const [writing, write] = useState(false);
  const [feedback, edit] = useState('');
  const [error, setError] = useState('');
  const [pending, wait] = useState<'preview' | 'confirm' | 'continue'>();
  const [preview, show] = useState<MergePreview>();
  const live = useRef(false);
  const lock = useRef(false);
  const recorded = useRef(onRecorded);
  recorded.current = onRecorded;
  function update(value: Status) {
    setStatus(value);
    if (value.receipt) recorded.current?.();
  }
  useEffect(() => {
    live.current = true;
    const controller = new AbortController();
    void api<Status>(base + '/result-merge', undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) update(value);
    }).catch(() => {
      if (!controller.signal.aborted) setError('没能查到上次是否已经改过原项目，请重新查看。');
    });
    return () => { live.current = false; controller.abort(); };
  }, [base, revision]);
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
  const visible = reports.filter(r => state ? changed && r.slot === choice && r.snapshotHash === target?.snapshotHash
    : choices.some(c => c.slot === r.slot && c.target.snapshotHash === r.snapshotHash));
  const report = visible.find(r => r.slot === choice);
  const eligible = !!status && (!state || changed);
  const offerTests = eligible && testInventory?.status === 'missing';
  const checkPage = eligible && !!report?.checks.some(item => item.id.startsWith('jobs-'));
  const {tests, page, busy:checking} = useProjectTests(base, choice, target?.snapshotHash, offerTests, checkPage, onBusy);
  const projectReport = tests.state.status === 'done' ? tests.state.report : undefined;
  const supplemented = tests.state.status === 'done' && !!projectReport && !!testInventory &&
    tests.state.extra === testInventory.missingCount;
  const canRepair = !!projectId && !!report && hasFailures(report);
  function startEditing() {
    if (report && !feedback) edit(repairDraft(report));
    write(true);
    setError('');
  }
  const busy = disabled || !!pending || checking;
  async function request(action: NonNullable<typeof pending>) {
    if (busy || lock.current || !status || !target || (state && !changed)) return;
    if (action === 'confirm' && (!preview?.id || preview.conflicts.length || Date.parse(preview.expiresAt ?? '') <= Date.now())) {
      show(undefined); setError('预览时间到了，请重新核对文件。'); return;
    }
    lock.current = true;
    wait(action);
    onBusy(true);
    setError('');
    const operation = changed ? 'rollback' : 'merge';
    try {
      if (action === 'continue') {
        if (!feedback.trim() || (changed && (!canRepair || !projectId || !report))) return;
        // 旧方案已写入时，从当前项目新建普通任务，不能再把旧副本覆盖回来。
        const next = changed
          ? await api<{id: string}>('/projects/' + encodeURIComponent(projectId!) + '/tasks',
            manualTask(feedback.trim(), '修复' + report!.checks.find(c => c.status === 'fail')!.label + '等问题',
              '复查列出的问题，确认原有功能仍可使用。列出通过、未通过和没有测到的部分。').payload)
          : await api<{id: string}>(base + '/continue', {...target, feedback: feedback.trim(), confirm: true});
        if (live.current) openTask(next.id);
      } else if (action === 'preview') {
        const {preview: plan} = await api<{preview: MergePreview}>(base + '/result-merge/preview', {...target, operation});
        if (plan.operation !== operation || plan.choice !== choice || plan.snapshotHash !== target.snapshotHash) {
          throw Error('这版文件变了，请重新打开任务。');
        }
        if (live.current) show(plan);
      } else {
        const value = await api<Status>(base + '/result-merge/confirm',
          {...target, operation, confirm: true, previewId: preview!.id, expectedHead: preview!.head});
        if (!value.receipt) throw Error('暂时没能核对操作结果，请重新查看。');
        if (live.current) { show(undefined); update(value); }
      }
    } catch (reason) {
      if (!live.current) return;
      const message = reason instanceof Error ? reason.message : '没能完成这次操作。';
      show(undefined);
      setError(message);
      // 确认请求失去响应时只核对状态，绝不自动重发写入请求。
      if (action === 'confirm') { setStatus(undefined); reload(n => n + 1); }
    } finally {
      lock.current = false;
      if (live.current) wait(undefined);
      onBusy(false);
    }
  }
  if (!status && !error) return <p className="quiet" role="status">正在查看原项目的修改记录…</p>;
  if (status && !state && !choices.length) return null;
  return <>
    {status && <CheckReport reports={visible} priorReports={priorReports} review={review} applied={changed}
      testInventory={testInventory} supplemented={supplemented} pageChecks={!!page}/>}
    {status && (!state || changed) && !visible.length && testInventory?.status !== 'complete' &&
      <TestCoverage inventory={testInventory} result supplemented={supplemented}/>}
    {(offerTests || page) && !writing && !preview && (!later || changed) && (choice && target
      ? <ProjectTests key={choice + target.snapshotHash} slot={choice} state={offerTests ? tests.state : undefined}
        page={page} disabled={busy} missing={testInventory?.missingCount ?? 0} inventoryUnknown={testInventory?.status === 'unknown'}
        local={report} applied={changed} confirm={tests.confirm} refresh={tests.refresh}
        caution={caution || review === 'changes' || review === 'uncertain'}/>
      : !state && <p className="quiet">想补测项目自带的测试，请先在下方选一版。</p>)}
    <section className="result-panel" aria-label="处理这次修改">
    {!status ? <button className="secondary" disabled={busy} onClick={() => {setError(''); reload(n => n + 1);}}>重新查看</button>
      : preview ? <ConfirmResult key={preview.id} preview={preview} caution={caution || review === 'changes' || review === 'uncertain'}
        busy={busy} pageCheck={pageOutcome(page?.state)}
        unchecked={report && notVerified(report)}
        incomplete={testInventory && testInventory.status !== 'complete' && !supplemented} projectReport={projectReport}
        close={() => show(undefined)} confirm={() => void request('confirm')} retry={() => void request('preview')}/>
      : state && !writing ? <div className="result-bar">
        <div role="status"><strong>{changed ? label(choice!) + ' 已用到原项目' : state === 'rolled_back' ? '已撤销这次修改' : '还没能确认文件是否已改好'}</strong>
          <p>{changed ? '已在本机保存之前的版本。撤销前会先检查有没有新的改动。'
            : state === 'rolled_back' ? '原项目已恢复到修改前的版本，方案和记录都还在。' : '请先核对原项目里的文件。为避免覆盖你的改动，工作台已停下。'}</p></div>
        {changed && <div className="result-buttons">
          {canRepair && <button className="primary" disabled={busy} onClick={startEditing}>准备修复</button>}
          <button className="secondary" disabled={busy} onClick={() => void request('preview')}>{pending ? '正在核对…' : '撤销这次修改'}</button>
        </div>}
      </div>
      : later && !state ? <div className="result-bar"><p role="status">先不改原项目。方案还在，随时可以回来。</p>
        <button className="secondary" disabled={busy} onClick={() => postpone(false)}>再看看</button></div>
      : writing ? <div className="result-edit">
        <label>{changed ? '新任务要修哪些问题？' : '方案 ' + selected + ' 还想改哪里？'}
          <textarea autoFocus maxLength={2000} disabled={busy} value={feedback} onChange={e => edit(e.target.value)}
            placeholder="比如，常用筛选放在左边，再加一个「清空筛选」按钮。" rows={report && hasFailures(report) ? 6 : 3}/></label>
        <p>{changed ? '先保存要求。等你确认开始，助手才会按原项目现在的内容在副本里修复。原项目不会自动改动。'
          : '先把要求存成新任务。等你确认开始协作后，A 会在新副本里接着改，B 负责检查。原项目和这一版都会保留。'}</p>
        <div className="result-buttons">
          <button className="primary" disabled={busy || !feedback.trim()} onClick={() => void request('continue')}>
            {pending ? '正在核对文件…' : changed ? '新建修复任务' : '新建修改任务'}</button>
          <button className="secondary" disabled={busy} onClick={() => {write(false); setError('');}}>取消</button>
        </div>
      </div> : <div className="result-bar">
        <div><strong>{choices.length === 1 ? '方案 ' + selected + '，接下来怎么做？' : '选一版，再决定怎么做'}</strong>
          <p>点「用这一版」先看会改哪些文件。等你确认后，才会改原项目。</p></div>
        <div className="result-buttons">
          {choices.length > 1 && <select aria-label="要用哪一版" value={selected} disabled={busy} onChange={e => {
            select(e.target.value); setError(''); edit('');
          }}><option value="">选择版本</option>
            {choices.map(({slot}) => <option key={slot} value={slot}>{label(slot)}</option>)}</select>}
          <button className="primary" disabled={busy || !target} onClick={() => void request('preview')}>
            {pending ? '正在核对文件…' : '用这一版'}</button>
          <button className="secondary" disabled={busy || !target} onClick={startEditing}>接着改</button>
          <button className="result-skip" disabled={busy} onClick={() => postpone(true)}>暂时不用</button>
        </div>
      </div>}
    {error && <p role="alert" className="warning">{error}</p>}
    </section>
  </>;
}
