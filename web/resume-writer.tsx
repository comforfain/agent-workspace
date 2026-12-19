import {useContext, useEffect, useId, useRef, useState} from 'react';
import {supportsRole} from '../shared/agents';
import {blockedPairModels, type PairRun, type WriterDraft} from '../shared/pair';
import {AgentContext, AgentPicker, previousChoice, selectableAgent, useAssignment} from './agents';
import {api} from './api';
import {fileStatus} from './review';
import './resume-writer.css';

type Props = {
  pair: PairRun;
  busy: boolean;
  disabled: boolean;
  start: (body: unknown) => void;
};

type View = {state: 'loading'} | {state: 'error'; message: string} | {state: 'ready'; draft: WriterDraft};

function writerCalls(pair: PairRun) {
  return pair.mode === 'solo' ? '只调用 A 1 次' : '调用 A 1 次，再让 B 最多检查 1 次';
}

// 接口也可能返回路径或底层诊断，只展示能逐字核对的本机提示。
function draftIssue(reason: unknown) {
  const message = reason instanceof Error ? reason.message : '';
  switch (message) {
    case 'A 的副本里有已暂存的改动，请先核对。工作台没有改动文件。':
    case '无法核对 A 副本的暂存区，请先检查副本。':
    case '这些改动里可能有私密信息或不适合备份的文件。请先检查 A 的副本。':
    case '原来的检查意见和修改记录对不上，暂时不能接着改。':
    case '原来的检查意见有缺失，请先核对。':
    case '项目版本已变化，请重新创建任务。':
    case '任务信息已变化，请重新确认。':
    case '任务已有新进展，或现在不能让 A 接着改。请刷新查看。':
    case '找不到这次修改的来源，请回到原任务核对。':
    case '请先准备项目副本。':
    case '找不到协作任务。':
      return message;
    case '变更超出 AI 评审范围，请缩小任务或手动审查。':
    case '候选快照最多支持 100 个变更文件。':
    case '候选快照单个文件不得超过 4 MiB，文件内容合计不得超过 16 MiB。':
      return '这次改动太多或文件太大，工作台无法完整核对。请先检查副本，或把需求拆成几个小任务。';
    case '生成快照期间候选文件发生变化，请重新检查。':
    case '读取期间文件被修改。':
      return '刚才读取时文件发生了变化，请等编辑结束后重新查看。';
    case '变更涉及敏感路径、凭证或本机目录，已停止发送，请手动审查。':
      return '改动里可能有私密信息或本机路径。请先检查 A 的副本。';
    case '文本材料中含内嵌图片，已停止发送。':
    case '变更中有二进制或非 UTF-8 文件，请手动审查。':
    case '候选快照不支持链接、硬链接、子模块或特殊文件。':
      return '有些文件无法当作普通文本来检查。请先在 A 的副本中核对这些文件。';
    default:
      return '暂时读不到任务副本。请检查工作台是否连接，副本是否还在原来的位置。';
  }
}

export async function readWriterDraft(pair: PairRun, signal: AbortSignal): Promise<View> {
  try {
    const {draft} = await api<{draft: WriterDraft}>('/tasks/' + encodeURIComponent(pair.taskId) + '/pair/writer-draft',
      {runId: pair.id}, signal);
    signal.throwIfAborted();
    if (draft?.runId !== pair.id || typeof draft.snapshotHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(draft.snapshotHash) || !Array.isArray(draft.files) ||
      !draft.files.every(file => typeof file?.path === 'string' && file.path && typeof file.patch === 'string' &&
        ['modified', 'deleted', 'added', 'typechanged'].includes(file.status) &&
        (file.truncated === undefined || typeof file.truncated === 'boolean'))) {
      return {state: 'error', message: '读到的文件和这次任务对不上。请重新查看改动。'};
    }
    return {state: 'ready', draft};
  } catch (reason) {
    return {state: 'error', message: signal.aborted ? '读取副本超时了，请重试。' : draftIssue(reason)};
  }
}

function DraftFiles({files}: Pick<WriterDraft, 'files'>) {
  const deleted = files.filter(file => file.status === 'deleted').length;
  return <div className="resume-writer-files">
    <strong>副本里有 {files.length} 个文件发生了变化{deleted > 0 && '，其中删除了 ' + deleted + ' 个'}</strong>
    <p>这里可能也有你手动改过的内容。点文件名就能查看改动。</p>
    <div className="resume-writer-list">
      {files.map(file => <details key={file.path}>
        <summary><span data-deleted={file.status === 'deleted'}>{fileStatus(file.status)}</span> <bdi>{file.path}</bdi></summary>
        <pre tabIndex={0} aria-label={file.path + ' 的改动'}>{file.patch || '没有可显示的文本差异。'}</pre>
        {file.truncated && <p className="warning">这里只显示了部分改动，请打开副本查看完整文件。</p>}
      </details>)}
    </div>
  </div>;
}

export function WriterConfirmation({pair, draft, busy, disabled, start}: Props & {draft: WriterDraft}) {
  const directory = useContext(AgentContext);
  const denied = blockedPairModels(pair);
  const agents = directory?.agents.map(agent => selectableAgent(agent, denied)) ?? [];
  const current = agents.find(agent => agent.id === directory?.defaultAgentId);
  const prior = agents.find(agent => agent.id === pair.writer.agentId && supportsRole(agent, 'write')) ?? current;
  const writer = useAssignment(prior && previousChoice(prior, pair.writer), 'write', denied);
  const reviewer = useAssignment(current && previousChoice(current, pair.reviewer), 'readOnly', denied);
  const consent = useId();
  const usage = useId();
  const solo = pair.mode === 'solo';
  const locked = disabled || busy;
  const allowed = writer.allowed && (solo ? !pair.reviewer : !!pair.reviewer && reviewer.allowed);
  if (draft.runId !== pair.id) return null;
  const changed = draft.files.length > 0;
  const repair = pair.rounds.length === 1;
  const action = repair ? '接着修复首轮问题' : changed ? '接着修改' : '按原需求重新做';
  function confirm() {
    if (locked || !allowed) return;
    start({runId: pair.id, snapshotHash: draft.snapshotHash, writer: writer.value, confirmWrite: true,
      ...(!solo && {reviewer: reviewer.value, confirmReview: true})});
  }
  return <div className="resume-writer-body">
    {changed ? <DraftFiles files={draft.files}/> : <strong>副本里没有发现文件改动。{repair
      ? '首轮记录还在，继续修复不会自动还原首轮文件。' : '确认后，A 会按原需求重新做。'}</strong>}
    <div className="resume-writer-models" data-solo={solo}>
      <AgentPicker slot="A" label="A · 修改副本" selection={writer} busy={locked}/>
      {!solo && <AgentPicker slot="B" label="B · 只检查，不改文件" selection={reviewer} busy={locked}/>}
    </div>
    <div id={consent}>
      {repair && <p>A 会根据首轮检查发现的问题接着修复。</p>}
      <p>开始前会再核对文件，内容变了就停止。{changed && '工作台会先备份上面列出的改动。'}只改副本，不改原项目。</p>
      <p>助手会收到原需求、共同补充说明和验收要求。A 能查看副本里的文件。{!solo && 'B 会看到修改后的代码差异。'}</p>
    </div>
    <div className="resume-writer-actions">
      <span id={usage}>{writerCalls(pair)}，会用你的账号额度。不会再自动修复。</span>
      <button type="button" className="primary" disabled={locked || !allowed} aria-describedby={consent + ' ' + usage}
        onClick={confirm}>{busy ? '正在启动…' : '确认让 A ' + action}</button>
    </div>
  </div>;
}

export function ResumeWriter(props: Props) {
  const {pair, disabled, busy} = props;
  const [opened, setOpened] = useState<{version: string; view: View}>();
  const pending = useRef<AbortController | null>(null);
  const controls = useId();
  const version = [pair.taskId, pair.id, pair.finishedAt, pair.rounds.at(-1)?.snapshotHash].join('/');
  const view = opened?.version === version ? opened.view : undefined;
  const locked = busy || disabled;
  const first = pair.rounds[0];
  function cancelRead() {
    pending.current?.abort();
    pending.current = null;
  }
  useEffect(() => cancelRead, [version]);
  async function load() {
    if (locked || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setOpened({version, view: {state: 'loading'}});
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    const next = await readWriterDraft(pair, signal);
    // 即使旧请求在取消后才返回，也不能盖掉新读取的文件清单。
    if (pending.current !== request) return;
    pending.current = null;
    setOpened({version, view: next});
  }
  function close() {
    if (busy) return;
    cancelRead();
    setOpened(undefined);
  }
  return <section className="resume-writer" aria-label="让 A 接着修改">
    <div className="resume-writer-heading">
      <div>
        <strong>{first ? '首轮检查已完成，已记录 ' + first.files.length + ' 个文件的改动' : '这一轮还没有保存修改记录'}</strong>
        {view?.state !== 'ready' && <>
          <p>{first ? '后来的修复' : '未完成的改动'}可能只在 A 的副本里。查看不会改文件，也不用 AI 额度。</p>
          <p>确认{first ? '继续修复' : '继续修改'}后才会用账号额度，{writerCalls(pair)}。</p>
        </>}
      </div>
      {view?.state === 'ready' && <button type="button" className="secondary" disabled={locked} onClick={load}>重新查看</button>}
      <button type="button" className="secondary" aria-expanded={!!view} aria-controls={controls}
        disabled={view ? busy : locked} onClick={view ? close : load}>{view ? '取消' : '查看未完成的改动'}</button>
    </div>
    <div id={controls} hidden={!view}>
      {view?.state === 'loading' && <p className="resume-writer-loading" role="status">正在核对副本里的文件…</p>}
      {view?.state === 'error' && <div className="resume-writer-actions">
        <p role="alert">{view.message}</p>
        <button type="button" className="secondary" onClick={load} disabled={locked}>重新查看</button>
      </div>}
      {view?.state === 'ready' && <WriterConfirmation {...props} draft={view.draft}/>}
    </div>
  </section>;
}
