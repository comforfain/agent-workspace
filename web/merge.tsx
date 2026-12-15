import { useEffect, useRef, useState } from 'react';
import type { Competition, Review } from '../server/competition-store';
import type { MergeFile, MergeOperation, MergePreview } from '../shared/merge';
import { api } from './api';
import { fileStatus } from './review';
import './merge.css';

interface PanelProps {
  competition: Competition;
  disabled: boolean;
  onRefresh: () => void;
  onBusy: (busy: boolean) => void;
}

function FileVersion({value}: {value: MergeFile['before']}) {
  if (!value) return <span className="merge-muted">无文件</span>;
  return <>
    <span>{value.size.toLocaleString('zh-CN')} B · 模式 <code>{value.mode}</code></span>
    <code className="merge-hash">SHA-256 {value.sha256}</code>
    {value.checkout && <code className="merge-hash">工作目录 CRLF · {value.checkout.size.toLocaleString('zh-CN')} B · SHA-256 {value.checkout.sha256}</code>}
  </>;
}

type FileSummary = Pick<MergeFile, 'path' | 'status'>;

function plannedFiles(competition: Competition, review: Review, operation: MergeOperation): FileSummary[] {
  const run = competition.acceptance;
  if (!run || run.legacy || run.id !== review.runId) return [];
  const snapshot = run.lanes.find(lane => lane.candidateId === review.candidateId && lane.slot === review.choice)?.snapshot;
  if (!snapshot || snapshot.id !== review.snapshotId || snapshot.hash !== review.snapshotHash) return [];
  // 初始清单仅解释已选版本。核对本地项目后，使用服务端返回的实际变更和冲突。
  const files: FileSummary[] = [];
  for (const {path, status} of snapshot.files) {
    if (status !== 'added' && status !== 'modified' && status !== 'deleted') return [];
    const inverse = status === 'added' ? 'deleted' : status === 'deleted' ? 'added' : 'modified';
    files.push({path, status: operation === 'merge' ? status : inverse});
  }
  return files;
}

function FileDetails({file}: {file: MergeFile}) {
  const [open, setOpen] = useState(false);
  return <>
    {file.binary ? <p className="merge-caution">二进制文件无法逐行预览，请先核对文件。</p> : file.patch ?
      <details onToggle={event => setOpen(event.currentTarget.open)}>
        <summary>查看内容变化</summary>
        {open && <pre tabIndex={0} aria-label={file.path + ' 文本差异'}>{file.patch.split('\n').map((line, i) => {
          const kind = line.startsWith('@@') ? 'range' : line.startsWith('+') ? 'insert' : line.startsWith('-') ? 'remove' : '';
          return <span key={i} className={kind}>{line || ' '}</span>;
        })}</pre>}
      </details> : <p className="merge-muted">没有可显示的文字变化。</p>}
    {file.truncated && <p className="merge-caution">这里只显示部分变化，确认后会应用完整文件。</p>}
    <details className="merge-tech">
      <summary>文件技术详情</summary>
      <dl className="task-meta">
        <dt>变更前</dt><dd><FileVersion value={file.before}/></dd>
        <dt>变更后</dt><dd><FileVersion value={file.after}/></dd>
      </dl>
    </details>
  </>;
}

export function ChangeList({files, checked}: {files: (FileSummary | MergeFile)[]; checked: boolean}) {
  if (!files.length) return null;
  const count = (status: MergeFile['status']) => files.filter(file => file.status === status).length;
  const deleted = count('deleted');
  return <>
    <div className="merge-counts">
      <strong>{checked ? '本次' : '预计'}涉及 {files.length} 个文件</strong>
      <span>新增 {count('added')}</span><span>修改 {count('modified')}</span>
      <span className={deleted ? 'merge-caution' : undefined}>删除 {deleted}</span>
    </div>
    <div className={'merge-files' + (checked ? '' : ' compact')} role="region" aria-label="待变更文件" tabIndex={0}>
      {files.map(file => <article className="merge-file" key={file.path}>
        <header><span className={'merge-status ' + file.status}>{fileStatus(file.status)}</span>
          <code><bdi>{file.path}</bdi></code></header>
        {'before' in file && <FileDetails file={file}/>}
      </article>)}
    </div>
    {deleted > 0 && <p className="merge-caution">请留意标为“删除”的 {deleted} 个文件，确认后它们会从本地项目中移除。</p>}
  </>;
}

const expiredMessage = '预览已过期，请重新预览并核对变更。';
function expiresAt(preview: MergePreview) {
  return Date.parse(preview.expiresAt ?? '') || 0;
}

function MergeAction({competition, disabled, onBusy, onRefresh, review}: PanelProps & {review: Review}) {
  const [receipt, setReceipt] = useState(competition.merge);
  const [preview, setPreview] = useState<MergePreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState<'preview' | 'confirm'>();
  const [error, setError] = useState('');
  const locked = useRef(false);
  const operation: MergeOperation = receipt ? 'rollback' : 'merge';
  const action = operation === 'merge' ? '合并' : '回退';
  const execution = competition.candidates.find(candidate => candidate.id === review.candidateId)?.executions.at(-1);
  const available = !receipt || receipt.status === 'merged';
  const busy = disabled || !!pending;
  const title = !receipt ? '把方案 ' + review.choice + ' 应用到本地项目'
    : receipt.status === 'merged' ? '方案 ' + review.choice + ' 已合并到本地项目'
    : receipt.status === 'rolled_back' ? '方案 ' + review.choice + ' 已回退，原文件已恢复'
    : '方案 ' + review.choice + ' 需要人工核查';

  useEffect(() => {
    if (!preview?.id || preview.conflicts.length || pending) return;
    const timer = window.setTimeout(() => {
      if (locked.current) return;
      setPreview(undefined);
      setConfirmed(false);
      setError(expiredMessage);
      onRefresh();
    }, Math.max(0, expiresAt(preview) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [preview, pending, onRefresh]);

  async function request(phase: 'preview' | 'confirm') {
    if (locked.current || disabled || !available) return;
    if (phase === 'confirm' && (!confirmed || !preview?.id || preview.conflicts.length || !preview.files.length)) return;
    // 同步占位，避免连续点击在 React 更新按钮状态前发出重复提交。
    locked.current = true;
    setPending(phase);
    setError('');
    setConfirmed(false);
    onBusy(true);
    const url = '/tasks/' + encodeURIComponent(competition.taskId) + '/merge/';
    const input = { operation, reviewId: review.id };
    try {
      if (phase === 'preview') {
        setPreview(undefined);
        const {preview: next} = await api<{preview: MergePreview}>(url + 'preview', input);
        if (next.operation !== operation || next.reviewId !== review.id || next.choice !== review.choice
          || next.snapshotHash !== review.snapshotHash) throw new Error('审查记录已更新，请核对最新选择并重新预览。');
        if (!next.conflicts.length) {
          if (!next.id || expiresAt(next) <= Date.now()) throw new Error(expiredMessage);
          if (!next.files.length) throw new Error('预览中没有可应用的文件变更。');
          const expectedHead = receipt?.mergeCommit ?? review.targetHead;
          if (next.branch !== review.targetBranch || next.baseCommit !== review.targetHead || next.head !== expectedHead) {
            throw new Error('本地项目的分支或版本已经变化，请重新核对。');
          }
        }
        setPreview(next);
        if (next.conflicts.length) onRefresh();
      } else {
        if (!preview?.id || expiresAt(preview) <= Date.now()) throw new Error(expiredMessage);
        const result = await api<{competition: Competition}>(url + 'confirm', {
          ...input, previewId: preview.id, expectedHead: preview.head, confirm: true,
        });
        setPreview(undefined);
        if (!result.competition.merge) throw new Error('未收到操作记录，请刷新并核查目标分支。');
        setReceipt(result.competition.merge);
        onRefresh();
      }
    } catch (reason) {
      setPreview(undefined);
      setError(reason instanceof Error ? reason.message : '操作未完成，请刷新并核对记录。');
      onRefresh();
    } finally {
      locked.current = false;
      setPending(undefined);
      onBusy(false);
    }
  }

  return <section className="task-worktree merge-panel" aria-label="本地合并与回退" aria-busy={!!pending}>
    <div className="merge-heading">
      <h4 aria-live="polite">{title}</h4>
      <span>分支 <code>{review.targetBranch}</code></span>
    </div>
    {receipt?.status === 'interrupted' && <p className="warning" role="alert">
      操作中断或记录异常，暂时无法确认文件是否已更改。请人工核查本地文件和项目历史。工作台不会自动重试。
    </p>}
    {receipt?.status === 'rolled_back' && <p>本次合并的改动已撤销，审查记录仍然保留。这里可以回看当时的效果。想让 AI 帮你选方案，可以新建任务，完成本地检查后再获取建议。</p>}
    {available && <>
      {!receipt && <p>确认后，工作台会把选定版本的文件写入本地项目，不会上传代码。</p>}
      {receipt && <p>这次合并只改动了本地项目，没有上传代码。回退可撤销这次合并，恢复原文件。</p>}
      {!preview && <p className="merge-muted">预览不会改动文件。{receipt ? '如果合并后没有其他改动，就可以在这里回退。'
        : '合并后，在这个分支上继续修改文件或提交新版本之前，可以在这里回退。'}</p>}
      {error && <p className="warning" role="alert">{error}</p>}
      {!!preview?.conflicts.length && <div className="warning merge-conflicts" role="alert">
        <strong>暂时无法{action}，请先处理以下问题，再重新预览。</strong>
        <ul>{preview.conflicts.map((text, i) => <li key={i}>{text}</li>)}</ul>
      </div>}
      <ChangeList files={preview?.files ?? plannedFiles(competition, review, operation)} checked={!!preview && !preview.conflicts.length}/>
      {preview?.id && !preview.conflicts.length && <>
        <div className="merge-confirm">
          <p>{operation === 'merge'
            ? '确认后会应用上面的全部变更。继续修改项目之前，可以在这里撤销。'
            : '确认后会恢复合并前的文件，并保留这次合并和回退的记录。'}</p>
          <p className="merge-muted">候选方案会保留。操作时会跳过项目的自动脚本（Git 钩子）。</p>
          <label><input type="checkbox" disabled={busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>
            <span>我已核对文件，确认{operation === 'merge' ? '将方案 ' + review.choice + ' 合并到分支' : '撤销这次合并并回退分支'} <code>{preview.branch}</code></span>
          </label>
          <span className="merge-muted">预览有效期至 <time dateTime={preview.expiresAt!}>
            {new Date(expiresAt(preview)).toLocaleString('zh-CN')}</time></span>
        </div>
        <div className="task-actions">
          <button type="button" className="primary" disabled={busy || !confirmed} onClick={() => void request('confirm')}>
            {pending === 'confirm' ? '正在' + action + '…' : '确认' + action + ' ' + preview.branch}
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => { setPreview(undefined); setConfirmed(false); }}>取消</button>
        </div>
      </>}
      {(!preview || !!preview.conflicts.length) && <div className="task-actions">
        <button type="button" className={receipt ? 'secondary' : 'primary'} disabled={busy} onClick={() => void request('preview')}>
          {pending === 'preview' ? '正在预览…' : (preview ? '重新预览' : '预览') + action}
        </button>
      </div>}
    </>}
    <details className="merge-tech">
      <summary>技术详情</summary>
      <dl className="task-meta">
        {execution && <><dt>执行模型</dt><dd><code>{execution.model || 'CLI 默认模型'}</code> · {execution.reasoningEffort || '默认推理档位'}</dd></>}
        <dt>基准提交</dt><dd><code>{review.targetHead}</code></dd>
        <dt>审批快照</dt><dd><code>{review.snapshotHash}</code></dd>
        {preview && <><dt>预期 HEAD</dt><dd><code>{preview.head}</code></dd></>}
        {receipt?.mergeCommit && <><dt>合并提交</dt><dd><code>{receipt.mergeCommit}</code></dd></>}
        {receipt?.rollbackCommit && <><dt>回退提交</dt><dd><code>{receipt.rollbackCommit}</code></dd></>}
        {receipt?.pendingCommit && <><dt>待核查提交</dt><dd><code>{receipt.pendingCommit}</code></dd></>}
      </dl>
      {available && <p>{operation === 'merge' ? '合并会创建一个本地提交，再将目标分支快进到该提交。'
        : '回退会创建一个反向提交，恢复基准提交中的文件树。'}不会推送或修改候选工作区。</p>}
    </details>
  </section>;
}

export function MergePanel(props: PanelProps) {
  const {competition} = props;
  const {review, merge} = competition;
  if (!review?.snapshotHash || review.choice === 'defer') return null;
  // 切换任务、更新审批或收到其他页面的提交后，丢弃本地预览及勾选状态。
  const key = [competition.id, review.id, review.snapshotHash, merge?.status, merge?.mergeCommit, merge?.rollbackCommit].join(':');
  return <MergeAction key={key} {...props} review={review}/>;
}
