import {useEffect, useState} from 'react';
import {validRequestId} from './manual-request';
import {lookupAutomatic} from './queue-api';

type Lookup = {kind: 'checking' | 'missing' | 'failed' | 'invalid'} | {kind: 'found'; taskId: string};

// 只有用户点击启动才会写入。恢复草稿和再次核对都只查上次的编号，独立于当前项目准备和模型状态。
export function useAutomaticRecovery(projectId: string, attempt: {requestId: string} | undefined, busy: boolean) {
  const requestId = attempt?.requestId;
  const [round, setRound] = useState(0);
  const [result, setResult] = useState<{projectId: string; requestId: string; round: number; lookup: Lookup}>();
  const recheck = () => setRound(n => n + 1);
  useEffect(() => {
    if (busy || !validRequestId(requestId)) return;
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(15_000)]);
    function finish(lookup: Lookup) {
      if (!cancel.signal.aborted && requestId) setResult({projectId, requestId, round, lookup});
    }
    void lookupAutomatic(projectId, requestId, signal).then(taskId => {
      finish(taskId === null ? {kind: 'missing'} : {kind: 'found', taskId});
    }).catch(() => finish({kind: 'failed'}));
    return () => cancel.abort();
  }, [projectId, requestId, round, busy]);

  const lookup: Lookup | undefined = !attempt || busy ? undefined :
    !validRequestId(requestId) ? {kind: 'invalid'} :
    result?.projectId === projectId && result.requestId === requestId && result.round === round
      ? result.lookup : {kind: 'checking'};
  return {lookup, recheck};
}

type NoticeProps = {
  lookup: Lookup; same: boolean; disabled: boolean; recheck: () => void; open: (taskId: string) => void;
};

export function AutomaticRecovery({lookup, same, disabled, recheck, open}: NoticeProps) {
  if (lookup.kind === 'checking') return <div className="automatic-draft" role="status">
    正在核对上次提交，只查任务记录，不会启动助手。
  </div>;
  if (lookup.kind === 'found') return <div className="automatic-draft">
    <p role="status"><strong>上次的网页任务已创建。</strong>
      {same ? '打开原任务查看进度，无需再次启动。' : '打开原任务不会改动当前草稿。'}</p>
    <button type="button" disabled={disabled} onClick={() => open(lookup.taskId)}>打开原任务</button>
  </div>;
  if (lookup.kind === 'invalid') return <p className="warning" role="alert">
    上次提交的编号已损坏。请先到「任务列表」核对是否已创建。
  </p>;
  return <div className="automatic-draft">
    {lookup.kind === 'failed' ? <p role="alert">暂时无法核对上次提交。请检查工作台连接，再重新核对。不会自动重发。</p> :
      <p role="status">暂未找到上次的任务，请稍后再核对。{same && '用原计划确认启动时会沿用原编号。如果上次已受理，只会打开原任务。'}</p>}
    <button type="button" disabled={disabled} onClick={recheck}>重新核对</button>
  </div>;
}
