import type { Candidate, CandidateExecution, Competition } from '../server/competition-store';
import type { AutomaticStatus } from '../shared/automatic';
import { executionIssue } from './execution-issue.ts';

export function issueMessage(execution: CandidateExecution) {
  if (execution.status === 'interrupted') return '这一步中途停了，结果还没确认。';
  const issue = executionIssue(execution.error, execution.model);
  if (issue) return issue;
  return execution.error?.trim() ? '这一步没能完成，可以展开看原因。' : '这一步没能完成，暂时还不知道原因。';
}

export type LaneState = {
  slot: 'A' | 'B' | 'C';
  state: 'waiting' | 'active' | 'done' | 'issue' | 'stopping' | 'stopped';
  label: string;
  execution?: CandidateExecution;
};

type Slot = LaneState['slot'];

// 模型和执行信息只取同一候选的最新记录，不能用轮次的默认配置或上一轮结果补位。
function currentCandidate(record: Competition, slot: Slot): Candidate | undefined {
  const matches = record.candidates.filter(candidate => candidate.slot === slot);
  const candidate = matches[0];
  if (matches.length !== 1 || !candidate.id || candidate.kind !== (slot === 'C' ? 'fusion' : 'implementation')) return;
  const execution = candidate.executions.at(-1);
  if (!execution?.id || execution.slot !== slot) return;
  if (record.candidates.some(other => other !== candidate &&
    (other.id === candidate.id || other.executions.at(-1)?.id === execution.id))) return;
  if (execution.recoveredFrom && (execution.status !== 'succeeded' ||
    candidate.executions.at(-2)?.id !== execution.recoveredFrom)) return;
  const mirror = slot === 'C' ? record.fusion : record.lanes?.find(lane => lane.slot === slot);
  if (mirror && (mirror.slot !== slot || mirror.id !== execution.id)) return;
  return candidate;
}

function lane(slot: Slot, record?: Competition, status?: AutomaticStatus): LaneState {
  const stage = status?.stage;
  const waiting = (label: string): LaneState => ({slot, state: 'waiting', label});
  if (stage === 'preparing') return waiting('准备工作区');
  if (slot === 'C' && status && record?.fusion && record.fusion.kind !== 'web') return waiting('等待执行记录');
  const candidate = record && currentCandidate(record, slot);
  const execution = candidate?.executions.at(-1);
  const stopping = stage === 'stopping' || record?.status === 'cancelling';
  if (!execution || !candidate) {
    if (stopping) return {slot, state: 'stopping', label: '正在停止'};
    if (stage === 'fusing' && slot === 'C') return waiting('准备融合');
    return waiting(record ? '等待执行记录' : '准备中');
  }
  const result = (state: LaneState['state'], label: string): LaneState => ({slot, state, label, execution});
  const repair = slot !== 'C' && candidate.executions.length > 1 && !execution.recoveredFrom;
  // 阶段与执行记录独立刷新。修复开始时，原版的“成功”不是修复结果。
  if (status?.repairSlots?.includes(slot) && !repair) {
    return waiting(stage === 'repairing' ? '准备修复' : '同步修复结果');
  }
  // 续跑先检查保留下来的文件，原超时不能当作本次失败，也不能从原开始时间继续计时。
  if (status?.resuming === (slot === 'C' ? 'fusion' : 'pair') && execution.status === 'failed'
    && !['attention', 'cancelled'].includes(status.stage)) {
    if (stopping) return {slot, state: 'stopping', label: '正在停止'};
    return waiting(stage === 'checking' ? '本机复核中' : '同步复核结果');
  }
  switch (execution.status) {
    case 'cancelling': return result('stopping', '正在停止');
    case 'verifying':
    case 'running':
      if (stopping) return result('stopping', '正在停止');
      if (execution.finishedAt || (status && stage !== (slot === 'C' ? 'fusing' : repair ? 'repairing' : 'implementing'))) {
        return waiting('同步执行结果');
      }
      if (execution.status === 'verifying') return result('active', '本机复验中');
      return result('active', slot === 'C' ? '融合中' : repair ? '修复中' : status ? '制作中' : '执行中');
    case 'succeeded':
      if (!execution.finishedAt) return waiting('同步执行结果');
      if (execution.recoveredFrom) return result('done', '本机复核通过');
      return result('done', repair ? '修复版已生成' : status ? '已生成' : '实现完成');
    case 'failed': return result('issue', repair ? '修复失败' : '执行失败');
    case 'interrupted': return result('issue', '执行中断');
    case 'cancelled': return result('stopped', '已停止');
    default: return waiting('等待执行记录');
  }
}

export function laneStates(taskId: string, competition: Competition | null | undefined, status?: AutomaticStatus): LaneState[] {
  const record = taskId && competition?.taskId === taskId && competition.id ? competition : undefined;
  const slots: Slot[] = ['A', 'B'];
  const hasFusion = record?.fusion || record?.candidates.some(candidate => candidate.slot === 'C');
  if (status?.resuming === 'fusion' || (status && ['fusing', 'recommending', 'optimizing'].includes(status.stage))
    || (hasFusion && (!status || ['stopping', 'attention', 'complete', 'cancelled'].includes(status.stage)))) slots.push('C');
  return slots.map(slot => lane(slot, record, status));
}
