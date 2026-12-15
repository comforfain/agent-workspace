import { useState } from 'react';
import type { Fusion } from '../server/competition-store';
import type { AcceptanceRun } from '../shared/acceptance';
import type { AgentSelection } from '../shared/agents';
import { AgentPicker, ModelHint, useAssignment } from './agents';
import { hasSnapshot } from './review';

type ActionProps = {busy: boolean; disabled: boolean; error: string};

export function laneInProgress(lane?: Pick<Fusion, 'status'>) {
  return lane?.status === 'running' || lane?.status === 'cancelling' || lane?.status === 'verifying';
}

export function FusionForm({run, busy, disabled, error, onStart}: ActionProps & {
  run?: AcceptanceRun;
  onStart: (keepA: string, keepB: string, expectedRunId: string, assignment: AgentSelection) => void;
}) {
  const selection = useAssignment();
  const [draft, setDraft] = useState({keepA: '', keepB: '', runId: ''});
  if (!run) return <p className="quiet">完成 A、B 的独立验收后，可将两份实现的优点融合为方案 C。</p>;
  if (run.legacy || !['A', 'B'].every(slot => run.lanes.some(lane => lane.slot === slot && hasSnapshot(lane) && lane.sourceHash && !lane.error))) {
    return <p className="quiet">融合 C 需要 A、B 两份完整文件快照和可用的验收结果。请检查工作区后在本地复测。</p>;
  }
  // 窗口重新获得焦点时可能载入另一轮结果，保留已经填写的取舍供核对。
  const stale = !!(draft.keepA || draft.keepB) && draft.runId !== run.id;
  const ready = selection.allowed && !stale && !busy && !disabled && !!draft.keepA.trim() && !!draft.keepB.trim();
  return <form className="task-form task-worktree fusion-form" aria-label="方案融合 C" onSubmit={e => {
    e.preventDefault();
    if (ready) onStart(draft.keepA.trim(), draft.keepB.trim(), draft.runId, selection.value);
  }}>
    <AgentPicker slot="C" selection={selection} busy={busy}/>
    <ModelHint/>
    <div className="worktree-grid">{(['A', 'B'] as const).map(slot => {
      const key = slot === 'A' ? 'keepA' : 'keepB';
      return <label key={slot}>希望保留 {slot} 的哪些优点？
        <textarea required rows={3} maxLength={2000} disabled={busy} value={draft[key]}
          placeholder={slot === 'A' ? '例如，保留输入校验和边界处理' : '例如，沿用函数拆分和命名方式'}
          onChange={e => setDraft({...draft, [key]: e.target.value, runId: stale ? draft.runId : run.id})}/>
      </label>;
    })}</div>
    <p>启动将使用一次 {selection.agent?.name} 运行配额，并把以上要求和本轮验收的 A、B 两份 <code>{run.suite.modulePath}</code> 源码发送给所选引擎。
      工作台从同一基准提交创建独立工作区 C，写入完成后在本地用原套件复测三路，不自动合并。</p>
    {stale && <div className="warning" role="alert">验收结果已更新，启动前请核对两路代码和用例。
      <button type="button" onClick={() => setDraft({...draft, runId: run.id})}>已核对最新验收</button></div>}
    {error && <p className="warning" role="alert">{error}</p>}
    <div className="task-actions">
      <button className="primary" disabled={!ready}>{busy ? '正在启动…' : '批准写入并启动融合 C'}</button>
      <span className="quiet">每项最多 2,000 字，每个任务只能启动一次。</span>
    </div>
  </form>;
}
