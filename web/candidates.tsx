import type { Candidate, Competition, Fusion } from '../server/competition-store';
import { laneInProgress } from './fusion';
import { executionDuration, ExecutionModel, executionStatuses } from './comparison';

export { FileComparison } from './comparison';

const workflowStatuses: Record<string, string> = {
  awaiting_approval: '待审批', preparing: '正在准备工作区', blocked: '已阻塞', ready: '工作区就绪',
  implementing: '实现中', fusing: '融合中', cancelling: '正在停止', interrupted: '执行中断',
  failed: '执行失败', cancelled: '已停止', awaiting_verification: '待验收', verifying: '验收中',
  verification_failed: '验收未通过', web_checked: '网页复验完成', awaiting_review: '待人工审查', selected: '已选择方案', deferred: '已暂缓决定',
  merged: '已合并', rolled_back: '已回退', merge_interrupted: '合并或回退中断',
};

export function workflowLabel(competition: Competition) {
  if (competition.merge) return workflowStatuses[competition.merge.status === 'interrupted' ? 'merge_interrupted' : competition.merge.status];
  if (competition.workflow) return workflowStatuses[competition.workflow] ?? competition.workflow;
  return competition.status === 'partial' ? '部分完成' : executionStatuses[competition.status];
}

function ExecutionLog({candidate}: {candidate: Candidate}) {
  return <details className="lane-commands execution-log">
    <summary>执行记录（{candidate.executions.length}）</summary>
    <dl className="task-meta">
      <dt>候选</dt><dd><code>{candidate.id}</code></dd>
      <dt>分支</dt><dd><code>{candidate.branch}</code></dd>
      <dt>目录</dt><dd><code>{candidate.path}</code></dd>
    </dl>
    <ol>{candidate.executions.map(execution => <li key={execution.id}>
      <strong>{execution.recoveredFrom ? '本机复核通过 · 未调用模型' : executionStatuses[execution.status]}</strong>
      {!execution.recoveredFrom && <> · <ExecutionModel execution={execution}/></>}
      <div><time dateTime={execution.startedAt}>{new Date(execution.startedAt).toLocaleString('zh-CN')}</time>
        {(execution.finishedAt || laneInProgress(execution)) && ' · ' + executionDuration(execution)} · {execution.files.length} 个文件</div>
      <code>{execution.id}</code>
      {execution.exitTimedOut && <p className="quiet">Codex 回复后未在 30 秒内退出，工作台已停止进程并检查文件。</p>}
      {execution.id !== candidate.executions.at(-1)?.id && <p className="task-prose">{execution.error ?? execution.summary}</p>}
    </li>)}</ol>
  </details>;
}

export function CandidateResult({candidate, fusion, errorReported}: {candidate: Candidate; fusion?: Fusion; errorReported?: boolean}) {
  const lane = candidate.executions.at(-1);
  if (!lane) return <p className="quiet">方案 {candidate.slot} 尚无执行记录。</p>;
  const failed = lane.commands.filter(item => item.exitCode !== 0).length;
  return <article className="task-worktree candidate-result">
    <div className="lane-heading"><h4>{candidate.kind === 'fusion' ? '方案融合 ' : '方案 '}{candidate.slot}</h4>
      <span className="task-status" role="status">{lane.recoveredFrom ? '本机复核通过' : executionStatuses[lane.status]}</span></div>
    <ExecutionModel execution={lane}/>
    {lane.exitTimedOut && lane.status === 'succeeded' && <p className="quiet">进程收尾超时，已在本机核对并保留改动。功能仍需验收。</p>}
    {lane.summary && <details className="lane-commands">
      <summary>实现说明</summary><p className="task-prose lane-summary">{lane.summary}</p>
    </details>}
    {fusion && <details className="lane-commands">
      <summary>查看融合要求和原始校验值</summary>
      <dl className="task-meta lane-metrics">
        <dt>保留 A</dt><dd className="task-prose">{fusion.keepA}</dd>
        <dt>保留 B</dt><dd className="task-prose">{fusion.keepB}</dd>
        <dt>源文件校验</dt><dd>A <code title={fusion.sourceHashes.A}>{fusion.sourceHashes.A.slice(0, 12)}</code> · B <code title={fusion.sourceHashes.B}>{fusion.sourceHashes.B.slice(0, 12)}</code></dd>
        {fusion.kind === 'web' ? fusion.notes && <><dt>补充要求</dt><dd className="task-prose">{fusion.notes}</dd></>
          : <><dt>验收套件</dt><dd><code title={fusion.suiteHash}>{fusion.suiteHash.slice(0, 12)}</code></dd></>}
      </dl>
    </details>}
    <ExecutionLog candidate={candidate}/>
    {lane.error && !errorReported && <details className="lane-commands">
      <summary>{lane.status === 'failed' ? '查看失败原因' : '查看错误详情'}</summary>
      <p className="task-prose">{lane.error}</p>
    </details>}
    {lane.commands.length > 0 && <details className="lane-commands">
      <summary>已执行命令（{lane.commands.length}）{failed > 0 && <span className="run-issue"> · {failed} 个非零退出码</span>}</summary>
      <ol>{lane.commands.map((item, index) => <li key={index}>
        <code>{item.command}</code><span className={item.exitCode !== 0 ? 'command-error' : ''}>退出码 {item.exitCode}</span>
      </li>)}</ol>
    </details>}
  </article>;
}
