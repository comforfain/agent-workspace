import {useEffect, useRef, useState, type RefObject} from 'react';
import type {ProjectTrialTarget} from '../shared/project-trial';
import type {MergePreview, MergeReceipt} from '../shared/merge';
import {reviewKey} from './result-review';
import {taskReader} from './task-resource';
import {api} from './api';

export type Status = {choice?: string; receipt?: MergeReceipt; target?: ProjectTrialTarget};
type WriteRequest = Pick<MergePreview,'operation'|'head'|'choice'> & {target:ProjectTrialTarget; rejection?:string};
const commitId = (value:unknown) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

// 副本被移走后仍能从已采用的提交撤销。核对任务和凭据，不能用当前选项猜当时采用了哪一版。
export function resultRecord(value: Status, taskId: string): Status {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('没能读取修改记录。');
  const {receipt, choice, target} = value;
  if (!receipt && !Object.keys(value).length) return {};
  if (receipt?.status === 'interrupted') return {receipt};
  if (receipt && receipt.pendingCommit === null && commitId(receipt.mergeCommit) &&
      ((receipt.status === 'merged' && receipt.rollbackCommit === null) || (receipt.status === 'rolled_back' &&
        commitId(receipt.rollbackCommit) && receipt.rollbackCommit !== receipt.mergeCommit)) && target?.taskId === taskId &&
      typeof target.candidateId === 'string' && target.candidateId && typeof target.executionId === 'string' && target.executionId &&
      typeof target.snapshotHash === 'string' && /^[0-9a-f]{64}$/.test(target.snapshotHash) && choice &&
      (target.mode === 'pair' ? choice === 'A' : target.mode === 'competition' && ['A','B'].includes(choice))) {
    return {receipt, choice, target};
  }
  throw Error('这条记录与当前任务对不上，请重新核对。');
}

// 回执丢失后只按同一执行和同一份文件认领结果。撤销还要核对原来的采用提交。
function matchesRequest({choice,target}:Status, request:WriteRequest) {
  return !!target && choice === request.choice &&
    reviewKey(choice,target) === reviewKey(request.choice,request.target);
}

export function confirmedWrite(record:Status, request:WriteRequest) {
  const {receipt} = record;
  if (!receipt || !matchesRequest(record,request)) return false;
  return request.operation === 'rollback'
    ? receipt.status === 'rolled_back' && receipt.mergeCommit === request.head
    : receipt.status === 'merged' && receipt.mergeCommit !== request.head;
}

export function recheckWarning(record:Status, request:WriteRequest) {
  if (confirmedWrite(record,request) || record.receipt?.status === 'interrupted') return '';
  const reason = request.rejection ? request.rejection + ' ' : '';
  if (!record.receipt) return reason + '还没查到这次操作的记录。请先核对原项目，再重新查看，工作台不会重复提交。';
  if (request.operation === 'rollback' && matchesRequest(record,request) &&
    record.receipt.status === 'merged' && record.receipt.mergeCommit === request.head) {
    return reason + '原来的采用记录还在，暂时没查到这次撤销的记录。请先核对原项目。';
  }
  return '查到的记录和这次操作不一致。页面显示的是本机记录，请先核对原项目。';
}

type Options = {
  taskId:string; status?:Status; working:boolean; writing:boolean;
  lock:RefObject<boolean>; live:RefObject<boolean>;
  update:(status?:Status) => void; clearChecks:() => void; setError:(message:string) => void;
};

// 预览有时限。确认前仍需核对是否有实际改动、冲突和有效凭据。
export function readyToConfirm(preview?:MergePreview, now = Date.now()) {
  return !!preview?.id && !!preview.files.length && !preview.conflicts.length &&
    Date.parse(preview.expiresAt ?? '') > now;
}

export function matchesPreview(plan:MergePreview, choice:string, target:ProjectTrialTarget, status:Status) {
  const undo = status.receipt?.status === 'merged';
  return plan.operation === (undo ? 'rollback' : 'merge') && plan.choice === choice &&
    plan.snapshotHash === target.snapshotHash && plan.reviewId === 'result:' + target.mode + ':' + target.candidateId &&
    commitId(plan.head) && plan.head === (undo ? status.receipt?.mergeCommit : plan.baseCommit);
}

// 采用记录还决定页面上可用的验收、反馈和补测。只通过 update 通知同一面板切换版本。
export function useResultAdoption({taskId,status,working,writing,lock,live,update,clearChecks,setError}:Options) {
  const base = '/tasks/' + encodeURIComponent(taskId) + '/result-merge';
  const [revision, reload] = useState(0);
  const [preview, show] = useState<MergePreview>();
  const [syncVersion, queueSync] = useState(0);
  const [synced, markSynced] = useState(0);
  const [editStale, setEditStale] = useState(false);
  const changes = useRef<BroadcastChannel | null>(null);
  const awaitingReceipt = useRef<WriteRequest | undefined>(undefined);
  const syncing = !!status && syncVersion !== synced;
  const operation = status?.receipt?.status === 'merged' ? 'rollback' : 'merge';

  function readAgain() {
    if (lock.current) return;
    setError('');
    setEditStale(false);
    clearChecks();
    update(undefined);
    reload(n => n + 1);
  }
  useEffect(() => {
    const reader = taskReader<Status>(base, ({data,error}) => {
      if (error || !data) { setError(error || '没能查到上次是否已经改过原项目，请重新查看。'); return; }
      const expected = awaitingReceipt.current;
      awaitingReceipt.current = undefined;
      setError(expected ? recheckWarning(data,expected) : '');
      update(data);
    }, async (path,_,signal) => resultRecord(await api<Status>(path,undefined,signal),taskId));
    void reader.start();
    return () => reader.stop();
  }, [base, revision]);

  // 只广播同一任务有变动，不传文件、反馈或采用结论。无法跨页通信时，切回窗口仍会核对。
  useEffect(() => {
    const refresh = () => queueSync(n => n + 1);
    window.addEventListener('focus', refresh);
    try {
      changes.current = new BroadcastChannel('workspace.result.' + taskId);
      changes.current.onmessage = refresh;
    } catch { /* 部分浏览器限制跨页通信 */ }
    return () => {
      window.removeEventListener('focus', refresh);
      changes.current?.close();
      changes.current = null;
    };
  }, [taskId]);
  // 忙碌时收到通知也不能丢。只向后台读取最新记录，不重发确认，不覆盖正在编辑的文字。
  useEffect(() => {
    if (!status || working || !syncing) return;
    const controller = new AbortController();
    async function sync() {
      try {
        const value = await api<Status>(base, undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
        if (controller.signal.aborted || lock.current) return;
        const next = resultRecord(value, taskId);
        if (JSON.stringify(next) === JSON.stringify(status)) return;
        if (writing) { setEditStale(true); return; }
        show(undefined);
        setError('');
        clearChecks();
        update(next);
      } catch {
        if (controller.signal.aborted || lock.current) return;
        if (writing) { setEditStale(true); return; }
        show(undefined);
        clearChecks();
        update(undefined);
        setError('暂时无法核对原项目的最新记录。请重新查看，再决定下一步。');
      } finally {
        if (!controller.signal.aborted) markSynced(syncVersion);
      }
    }
    void sync();
    return () => controller.abort();
  }, [base, status, working, writing, taskId, syncVersion, syncing]);

  async function previewChange(choice:string, target:ProjectTrialTarget) {
    if (!status) return;
    const {preview:plan} = await api<{preview:MergePreview}>(base + '/preview', {...target,operation});
    if (!matchesPreview(plan,choice,target,status)) throw Error('这版文件变了，请重新打开任务。');
    if (live.current) show(plan);
  }

  async function confirm(choice:string, target:ProjectTrialTarget) {
    if (!preview) return;
    const expected = {target,choice,operation,head:preview.head} satisfies WriteRequest;
    awaitingReceipt.current = expected;
    try {
      const value = await api<Status>(base + '/confirm',
        {...target,operation,confirm:true,previewId:preview.id,expectedHead:preview.head});
      const confirmed = resultRecord(value,taskId);
      if (!confirmedWrite(confirmed,expected)) throw Error('暂时没能核对操作结果，请重新查看。');
      awaitingReceipt.current = undefined;
      if (live.current) { show(undefined); update(confirmed); }
    } catch (reason) {
      if (!live.current) return;
      show(undefined);
      // 确认回执丢失后只重读记录。明确拒绝的原因会保留到核实本机结果。
      if (awaitingReceipt.current && reason instanceof Error && 'status' in reason &&
          typeof reason.status === 'number' && reason.status >= 400 && reason.status < 500) {
        awaitingReceipt.current.rejection = reason.message;
      }
      update(undefined);
      reload(n => n + 1);
    } finally {
      try { changes.current?.postMessage('refresh'); } catch { /* 仍可在切回页面时核对 */ }
    }
  }

  return {preview, syncing, editStale, readAgain, previewChange, confirm, closePreview:() => show(undefined)};
}
