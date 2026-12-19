import { useState, type ReactNode } from 'react';
import type { Competition, Review } from '../server/competition-store';
import type { AcceptanceLane, AcceptanceRun } from '../shared/acceptance';

const fileStatuses: Record<string, string> = {
  A: '新增', M: '修改', D: '删除', R: '重命名', T: '类型变更', '??': '新增',
  added: '新增', modified: '修改', deleted: '删除', renamed: '重命名', untracked: '新增', typechanged: '类型变更',
};

export function fileStatus(status: string) {
  return fileStatuses[status.trim()] ?? status;
}

export function hasSnapshot(lane: AcceptanceLane) {
  return !!(lane.snapshot?.hash && lane.candidateId && lane.executionId);
}

export function SnapshotSummary({lane}: {lane: AcceptanceLane}) {
  const {snapshot} = lane;
  if (!snapshot || !hasSnapshot(lane)) return <p className="quiet">本轮未取得完整文件快照。</p>;
  return <details className="snapshot-summary">
    <summary>查看 {snapshot.files.length} 个文件 · <code>{snapshot.hash.slice(0, 12)}</code></summary>
    <dl className="task-meta">
      <dt>基准</dt><dd><code>{snapshot.baseCommit}</code></dd>
      <dt>快照</dt><dd><code>{snapshot.id}</code></dd>
      <dt>校验值</dt><dd><code>{snapshot.hash}</code></dd>
      <dt>候选</dt><dd><code>{lane.candidateId}</code></dd>
      <dt>执行</dt><dd><code>{lane.executionId}</code></dd>
    </dl>
    <ul>{snapshot.files.map(file => <li key={file.path}>
      <strong>{fileStatus(file.status)} · <code>{file.path}</code></strong>
      <div>{file.mode && <><code>{file.mode}</code> · </>}{file.size.toLocaleString('zh-CN')} B</div>
      {file.hash && <code>{file.hash}</code>}
    </li>)}</ul>
  </details>;
}

function choiceLabel(choice: string) {
  return choice === 'defer' ? '暂缓决定' : '方案 ' + choice;
}

export function ReviewRecord({review, archived}: {review: Review; archived: boolean}) {
  return <div className={archived ? 'review-record archived' : 'review-record'}>
    <p role="status"><strong>{archived ? '历史选择' : '已记录'} · {choiceLabel(review.choice)}</strong>
      {' · '}<time dateTime={review.reviewedAt}>{new Date(review.reviewedAt).toLocaleString('zh-CN')}</time></p>
    {archived && <p className="quiet">本次选择已失效，仅作留档。</p>}
    {review.snapshotHash && <dl className="task-meta">
      <dt>验收记录</dt><dd><code>{review.runId}</code></dd>
      <dt>候选</dt><dd><code>{review.candidateId}</code></dd>
      <dt>文件快照</dt><dd><code>{review.snapshotId}</code></dd>
      <dt>校验值</dt><dd><code>{review.snapshotHash}</code></dd>
      <dt>目标分支</dt><dd><code>{review.targetBranch}</code> · <code>{review.targetHead}</code></dd>
    </dl>}
  </div>;
}

// 结果摘要、AI 建议和手动选择共用同一份候选资格，避免把旧成绩套到新文件上。
export function reviewOptions({target, candidates}: Competition, run: AcceptanceRun) {
  const total = run.suite.cases.length;
  return run.lanes.map(lane => {
    const tested = !!lane.sourceHash && !lane.error && total > 0 && lane.results.length === total;
    const latest = candidates.find(item => item.id === lane.candidateId && item.slot === lane.slot)?.executions.at(-1);
    const current = !!latest && latest.id === lane.executionId;
    const complete = !!(current && tested && !run.legacy && hasSnapshot(lane) && target?.head === lane.snapshot?.baseCommit);
    const score = tested ? `${lane.passed} / ${total} 通过` : '未完成检查';
    const passed = tested && lane.passed === total && lane.results.every(item => item.status === 'passed');
    return {...lane, model: current ? latest.model || 'CLI 默认模型' : null, complete,
      succeeded: !!latest?.finishedAt && latest.status === 'succeeded', available: !!target && complete && passed,
      score: !hasSnapshot(lane) ? '缺少快照' : current ? score : '需要复测'};
  });
}

export function ReviewForm({run, competition, busy, disabled, error, onChoose, children, recommended}: {
  run: AcceptanceRun; competition: Competition;
  children?: ReactNode; recommended?: string | null;
  busy: boolean; disabled: boolean; error: string; onChoose: (choice: string) => void;
}) {
  const {target, review} = competition;
  const saved = review?.runId === run.id ? review : undefined;
  const [choice, setChoice] = useState(saved?.choice);
  if (run.legacy || !run.lanes.some(hasSnapshot)) {
    return saved ? <ReviewRecord review={saved} archived/> : null;
  }
  const options = reviewOptions(competition, run);
  const selected = options.find(lane => lane.slot === choice && lane.available);
  const suggestion = options.find(lane => lane.slot === recommended && lane.available);
  const ready = !!target && !busy && !disabled && (!!selected || choice === 'defer') && saved?.choice !== choice;
  const changed = saved && saved.choice !== choice;
  const matches = selected && saved && !changed && saved.candidateId === selected.candidateId
    && saved.snapshotId === selected.snapshot?.id && saved.snapshotHash === selected.snapshot?.hash
    && saved.targetBranch === target?.branch && saved.targetHead === target?.head;
  return <><form className="task-form task-worktree review-form" aria-label="选择方案" onSubmit={e => {
    e.preventDefault();
    if (choice && ready) onChoose(choice);
  }}>
    {!target && <p className="warning">无法确认目标分支和提交，请在本地重新检查后再选择。</p>}
    <fieldset disabled={disabled || busy || !target}>
      <legend>选哪个方案？</legend>
      {options.map(({slot, model, available, score}) => <label key={slot}>
        <input type="radio" name="review" value={slot} checked={choice === slot} disabled={!available} onChange={() => setChoice(slot)}/>
        <span>{choiceLabel(slot)}{available && recommended === slot && <b className="review-pick">AI 推荐</b>}
          {model && <small>{model}</small>}<small>{score}</small></span>
      </label>)}
      <label><input type="radio" name="review" value="defer" checked={choice === 'defer'} onChange={() => setChoice('defer')}/>
        稍后再选</label>
    </fieldset>
    {saved && <details className="review-details"><summary>查看已保存的选择 · {choiceLabel(saved.choice)}</summary>
      <ReviewRecord review={saved} archived={false}/></details>}
    {error && <p className="warning" role="alert">{error}</p>}
    <div className="task-actions">
      {suggestion && !choice ? <button className="primary" type="button" disabled={busy || disabled}
        onClick={() => onChoose(suggestion.slot)}>采纳 AI 建议，保存方案 {suggestion.slot}</button>
      : <button className={saved && !changed ? 'secondary' : 'primary'} disabled={!ready}>{busy ? '正在保存…' : saved && !changed ? '已保存' :
        selected ? '保存选择并查看改动' : '保存选择'}</button>}
      <span className="quiet">{matches ? '可以在下方预览，确认后才会写入项目。' : '只保存选择，项目文件不会改变。'}</span>
    </div>
  </form>
    {/* 改选时卸载旧面板，连同先前勾选的确认状态一起清除。 */}
    {matches && children}
  </>;
}
