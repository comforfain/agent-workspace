import { useContext, useEffect, useRef, useState } from 'react';
import { automaticAssignments } from '../shared/automatic-plan';
import { pairActive, pairModelRetry, pairStages, type PairReview, type PairRound, type PairRun } from '../shared/pair';
import type { AgentInfo, AgentSelection } from '../shared/agents';
import { isModelDenied, modelDeniedMessage } from '../shared/model-access';
import { AgentContext, AgentPicker, selectableAgent, useAssignment } from './agents';
import { api } from './api';
import { parsePatch } from './comparison';
import { fileStatus } from './review';
import type { PreviewSource } from '../shared/preview';
import { staticPage, type StaticPage } from './preview-document';
import { PreviewFrame } from './preview-frame';
import { TrialButton } from './trial-dialog';
import { ResultActions } from './result-actions';
import type { TestInventory } from '../shared/test-inventory';
import { TestCoverage } from './test-coverage';
import './pair.css';

type PairProps = {
  projectId: string;
  testInventory?: TestInventory;
  taskId: string; pair: PairRun | null; refresh: () => void; disabled: boolean;
  workspace: string; onBusy?: (busy: boolean) => void;
  openTask: (id: string) => void;
  continuation?: {choice: string; snapshotHash: string};
};

const phases = [
  ['writing', 'A 动手改'], ['reviewing', 'B 检查'], ['repairing', 'A 修问题'], ['rechecking', 'B 再检查'],
] as const;

function retryChoice(agent: AgentInfo | undefined, preferred: string): AgentSelection | undefined {
  if (!agent) return;
  const configured = agent.defaultModel;
  if (configured?.model === preferred && configured.reasoningEffort === 'low' &&
      !agent.unavailableModels?.includes(preferred)) return {agentId: agent.id};
  const option = agent.models.find(item => item.model === preferred && item.efforts.includes('low'));
  return option ? {agentId:agent.id, model:option.model, reasoningEffort:'low'} : {agentId:agent.id};
}

function PairStart({busy, disabled, start, continuation, retry}: {busy: boolean; disabled: boolean; start: (body: unknown) => void;
  continuation?: PairProps['continuation']; retry?: PairRun}) {
  const directory = useContext(AgentContext);
  // 任务记录可能比全局模型目录先刷新。换模型时立即排除已被拒绝的型号。
  const denied = retry && [retry.writer, ...(retry.rejectedAttempts ?? []).map(item => item.writer)];
  const available = directory?.agents.map(agent => selectableAgent(agent, denied)) ?? [];
  const defaults = directory && automaticAssignments(available, directory.defaultAgentId);
  const writeAgent = available.find(item => item.id === defaults?.A.agentId);
  const reviewAgent = available.find(item => item.id === directory?.defaultAgentId);
  const writer = useAssignment(retry ? retryChoice(writeAgent, 'gpt-6.1-terra') : defaults?.A, 'write', denied);
  const reviewer = useAssignment(retry ? retryChoice(reviewAgent, 'gpt-6.1-sol') :
    defaults?.B.agentId === directory?.defaultAgentId ? defaults?.B : undefined, 'readOnly', denied);
  const locked = busy || disabled;
  return <div className="pair-setup">
    {retry && <div className="pair-retry" role="status">
      <strong>A 没能开始修改，B 还没开始检查</strong>
      <p>{modelDeniedMessage(retry.writer.model!)}</p>
      <p>原来的要求和失败记录都在。你可以调整下面的模型，点确认后才会重新开始。</p>
    </div>}
    <p>{continuation && retry ? '工作台会先核对之前的副本。内容没变，A 才会接着改方案 ' + continuation.choice + '，B 再检查。'
      : continuation ? '确认开始后，工作台先把方案 ' + continuation.choice + ' 的改动复制到新副本。A 会接着改，原来那版还在。'
      : 'A 在项目副本里改代码，B 帮你检查。'}工作台也会在这台电脑上试一试能测的功能。B 或工作台发现明确问题时，A 最多再改一次，然后一起复查。</p>
    <div className="worktree-grid">
      <AgentPicker slot="A" label="A · 修改代码" selection={writer} busy={locked}/>
      <AgentPicker slot="B" label="B · 检查问题，不改文件" selection={reviewer} busy={locked}/>
    </div>
    <div className="pair-consent">
      <div id="pair-consent">
        <strong>最多调用 AI 4 次</strong> · 会用你账号里的额度
        <p>AI 会看到你的要求、检查标准和补充说明。B 还会看到改过的代码。请别放入密码、密钥等私密信息。</p>
        <p>原项目不会自动改动。AI 检查完后，建议你再试一下。</p>
      </div>
      <button type="button" className="primary" aria-describedby="pair-consent"
        disabled={locked || !writer.allowed || !reviewer.allowed} onClick={() => start({
          writer: writer.value, reviewer: reviewer.value, confirmWrite: true, confirmReview: true, confirmRepair: true,
          seedHash: continuation?.snapshotHash, retryRunId: retry?.id,
        })}>{busy ? '正在启动…' : retry ? '确认换模型并重新开始' : '确认并开始双人协作'}</button>
    </div>
  </div>;
}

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

function DownloadChanges({taskId, hash}: {taskId: string; hash: string}) {
  return <div className="pair-download">
    <a className="secondary" download href={'/api/tasks/' + encodeURIComponent(taskId) + '/pair/archive/' + hash}>下载这版改动</a>
    <span>ZIP 仅含修改或新增的文件和清单，删除项只列在清单里。</span>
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
  const unavailable = [pair.writer, pair.reviewer].find(binding =>
    binding.model && isModelDenied(pair.error, binding.model));
  if (!unavailable?.model) return pair.error;
  return '当前登录的 ChatGPT 账号用不了 ' + unavailable.model + '。' +
    (pair.rounds.length ? '已保留之前的修改，不会自动重做。' : '这次协作已停止。');
}

function PairPreview({pair, hash, busy}: {pair: PairRun; hash: string; busy: boolean}) {
  const [page, setPage] = useState<StaticPage>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function open() {
    if (pending.current || busy) return;
    const controller = new AbortController();
    pending.current = controller;
    setError('');
    setLoading(true);
    try {
      const {item} = await api<{item: PreviewSource}>('/tasks/' + encodeURIComponent(pair.taskId) + '/pair/preview',
        undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (item.candidateId !== pair.id || item.executionId !== pair.id || item.slot !== 'A' || item.snapshotHash !== hash) {
        throw Error('协作记录已更新，请重新打开任务。');
      }
      setPage(staticPage(item, true));
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法读取网页。');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  return <section aria-label="修改结果预览">
    <div className="pair-preview-tools">
      <button type="button" className={page ? 'secondary' : 'primary'} disabled={busy || loading}
        onClick={() => page ? setPage(undefined) : void open()}>{loading ? '正在核对文件…' : page ? '收起预览' : '预览修改结果'}</button>
      <span>{page?.projectTrial ? '「试试筛选」用的是 6 条示例。点「运行看看」可以用模拟数据试用项目副本。'
        : page ? '这里只能看页面布局。' : '先看看改完的页面，不用 AI 额度。'}</span>
      {page?.trial && <TrialButton slot="A" page={page} disabled={busy}/>}
    </div>
    {error && <p className="warning" role="alert">{error}</p>}
    {page && <PreviewFrame page={page} slot="A"/>}
    {page?.limited && <p className="quiet">有些内容要运行项目后才能看到。</p>}
  </section>;
}

function PairProgress({pair, projectId, workspace, busy, cancel, openTask, onBusy, testInventory}: {
  testInventory?: TestInventory;
  projectId: string;
  pair: PairRun; workspace: string; busy: boolean; cancel: () => void; openTask: PairProps['openTask']; onBusy: (busy: boolean) => void;
}) {
  const {stage, rounds} = pair;
  const active = pairActive(stage);
  const current = phases.findIndex(([key]) => key === stage);
  const final = stage === 'passed' || stage === 'attention';
  const latest = rounds.at(-1);
  const review = latest?.review;
  const hint = stage === 'passed' ? 'B 看过代码，没发现明显问题。建议再试试功能。'
    : stage === 'attention' && review?.verdict === 'pass' ? 'B 看过代码了。还有检查没通过或没测到，建议先看下面的结果。'
    : stage === 'attention' ? (review?.verdict === 'changes' ? 'B 还发现了一些问题，建议先点「接着改」。' : 'B 还不能确定这版是否符合要求，请先试试。')
    : stage === 'cancelling' ? '正在停止。已经改过的文件会留在副本里。'
    : !active ? '已改过的文件还在副本里。下面是当时的记录。'
    : stage === 'repairing' || stage === 'rechecking' ? '这是最后一轮。检查完就停下，等你决定。'
    : '两位助手只在副本里工作。找到明确问题后，A 最多再改一次。';
  return <>
    <section className="studio-progress" aria-label="双人协作进度">
      <div className="live-heading">
        <h3 role="status">{pairStages[stage]}</h3>
        {active && <button type="button" className="secondary" disabled={busy || stage === 'cancelling'} onClick={cancel}>
          {busy || stage === 'cancelling' ? '正在停止…' : '停止协作'}
        </button>}
      </div>
      {current >= 0 && <ol className="studio-phases" aria-label="协作步骤">{phases.map(([key, name], index) =>
        <li key={key} data-done={index < current || undefined} aria-current={index === current ? 'step' : undefined}>{name}</li>)}</ol>}
      {pair.error && <p className="warning" role="alert">{pairError(pair)}</p>}
      {latest?.exitTimedOut && <p className="quiet">A 退出得有点慢，文件已经改好了。工作台核对后交给了 B。</p>}
      <p className="live-hint">{hint}</p>
      {final && review && <details className="task-extra" open={stage === 'attention'}>
        <summary>看看 B 怎么说</summary><ReviewNotes review={review}/></details>}
      {final && review && latest && <ResultActions taskId={pair.taskId} openTask={openTask} disabled={busy}
        testInventory={testInventory}
        projectId={projectId} reports={latest.localReport ? [latest.localReport] : []} review={review.verdict}
        priorReports={rounds.length > 1 && rounds[0].localReport ? [rounds[0].localReport] : []}
        onBusy={onBusy} caution={stage === 'attention'} choices={[{slot: 'A', target: {
          taskId: pair.taskId, candidateId: pair.id, executionId: pair.id, snapshotHash: latest.snapshotHash, mode: 'pair',
        }}]}/>}
      {!active && pair.finishedAt && latest && latest.files.some(file => file.status !== 'deleted' && /\.(?:html?|css)$/i.test(file.path)) &&
        <PairPreview key={pair.id + latest.snapshotHash} pair={pair} hash={latest.snapshotHash} busy={busy}/>}
      <details className="task-extra"><summary>{active ? '查看使用的模型' : '查看模型和项目副本'}</summary>
        <div className="pair-models"><span>A · {modelName(pair.writer)}</span><span>B · {modelName(pair.reviewer)}</span></div>
        {final && latest?.archiveHash && <DownloadChanges taskId={pair.taskId} hash={latest.archiveHash}/>}
        {!active && workspace && <PairFolder path={workspace}/>}
      </details>
    </section>
    {rounds.slice().reverse().map((round, index) =>
      <RoundDetails key={rounds.length - index} round={round} taskId={pair.taskId} number={rounds.length - index} history={index > 0 || !final}/>)}
  </>;
}

export function PairPanel({taskId, projectId, pair, refresh, disabled, workspace, onBusy, openTask, continuation, testInventory}: PairProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{message: string; stage?: PairRun['stage']; runId?: string}>();
  const locked = useRef(false);
  const retry = pair && pairModelRetry(pair) ? pair : undefined;
  async function request(action: 'start' | 'cancel', body: unknown) {
    if (locked.current || disabled) return;
    locked.current = true;
    setBusy(true);
    onBusy?.(true);
    setError(undefined);
    try {
      await api('/tasks/' + encodeURIComponent(taskId) + '/pair' + (action === 'cancel' ? '/cancel' : ''), body);
    } catch (reason) {
      setError({message: reason instanceof Error ? reason.message : '无法更新协作任务。', stage: pair?.stage, runId: pair?.id});
    } finally {
      // 回执丢失时先核对后端状态，避免误以为没有启动。
      try { await refresh(); }
      finally {
        locked.current = false;
        setBusy(false);
        onBusy?.(false);
      }
    }
  }
  return <section className="pair-panel" aria-label="双人协作">
    {retry && <TestCoverage inventory={testInventory} refresh={refresh}/>}
    {pair && !retry ? <PairProgress pair={pair} projectId={projectId} workspace={workspace} busy={busy || disabled} openTask={openTask}
      testInventory={testInventory}
      onBusy={value => {setBusy(value); onBusy?.(value);}} cancel={() => void request('cancel', {runId: pair.id})}/>
      : <PairStart key={retry?.id ?? 'initial'} busy={busy} disabled={disabled} retry={retry}
        start={body => void request('start', body)} continuation={continuation}/>}
    {!!pair?.rejectedAttempts?.length && <details className="task-extra">
      <summary>之前没能启动的记录 · {pair.rejectedAttempts.length} 次</summary>
      {pair.rejectedAttempts.map(item => <p key={item.id}>
        {new Date(item.startedAt).toLocaleString('zh-CN')} · 账号用不了 A 选的 {item.writer.model}，B 未启动。
      </p>)}
    </details>}
    {error && error.stage === pair?.stage && error.runId === pair?.id && <p className="warning" role="alert">{error.message}</p>}
  </section>;
}
