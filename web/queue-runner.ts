import {checkBinding, expectedTaskId, QueueMismatch, QueueRejected, readQueued, submitQueued} from './queue-api.ts';
import {
  emptyQueue, hasWaiting, moveWaiting, pendingItem, removeWaiting, restoreQueue,
  type QueueItem, type QueueState,
} from './task-queue.ts';

const transport = {checkBinding, expectedTaskId, readQueued, submitQueued};
const key = 'agent-workspace.web-queue.v1';
type Report = (queue?: QueueState) => void;
type Options = {io?: typeof transport; storage?: Pick<Storage, 'getItem' | 'setItem'>};

export function createQueueRunner({io = transport, storage}: Options = {}) {
  let queue = emptyQueue();
  try { queue = restoreQueue((storage ?? sessionStorage).getItem(key)); } catch { /* 当前页仍可排队。 */ }
  let report: Report = () => {};
  const listeners = new Set<() => void>();
  let reading = false;
  let approval = 0;

  function update(next: QueueState) {
    if (queue === next) return;
    queue = next;
    try { (storage ?? sessionStorage).setItem(key, JSON.stringify(next)); } catch { /* 不将授权写入其他存储。 */ }
    for (const listener of listeners) listener();
  }

  function replace(item: QueueItem, mode = queue.mode, message?: string) {
    update({items: queue.items.map(value => value.id === item.id ? item : value), mode, message});
  }

  function unsure(item: QueueItem, message: string) {
    const changed = item.status !== 'uncertain';
    replace({...item, status: 'uncertain'}, 'paused', message);
    if (changed) report(queue);
  }

  // 读进度不会重发写请求。只有用户确认后的一次连续执行能沿着 complete 进入下一项。
  async function check(manual = false) {
    const item = pendingItem(queue);
    if (reading || !item || !(item.status === 'active' || (manual && item.status === 'uncertain'))) return;
    reading = true;
    try {
      const stage = await io.readQueued(item, AbortSignal.timeout(15000));
      if (item !== pendingItem(queue)) return;
      if (stage === 'complete' || stage === 'attention' || stage === 'cancelled') {
        const more = hasWaiting(queue.items);
        const proceed = more && stage === 'complete' && queue.mode === 'running';
        const mode = !more ? 'done' : proceed ? 'running' : 'paused';
        replace({...item, status: stage, stage}, mode, mode === 'paused'
          ? stage === 'complete' ? '当前任务已完成，后续任务仍暂停。'
            : '本项未完成。查看任务后，可确认继续剩余项。' : undefined);
        if (proceed) void advance(approval);
        else report(queue);
      } else if (item.stage !== stage || item.status !== 'active') {
        replace({...item, stage, status: 'active'}, queue.mode,
          queue.mode === 'paused' ? '当前任务还在执行，后续任务已暂停。' : undefined);
        if (item.status === 'uncertain') report();
      }
    } catch (error) {
      if (item !== pendingItem(queue)) return;
      unsure(item, error instanceof QueueMismatch ? error.message : '无法确认执行进度。恢复连接后请核对，不会重复提交。');
    } finally { reading = false; }
  }

  async function advance(token: number) {
    const item = queue.items.find(value => value.status === 'waiting');
    if (!item || queue.mode !== 'running' || pendingItem(queue)) return;
    const approved = () => approval === token && queue.mode === 'running' && queue.items.includes(item);
    let taskId: string;
    try {
      taskId = await io.expectedTaskId(item.projectId, item.id);
      if (!approved()) return;
      await io.checkBinding(item, AbortSignal.timeout(15000));
    } catch (error) {
      if (!approved()) return;
      update({...queue, mode: 'paused', message: error instanceof QueueMismatch ? error.message : '未能核对本机配置，本项尚未提交。'});
      report(queue);
      return;
    }
    // 检查期间可能已暂停、调整顺序或离开页面。再次检查授权，先保存预期编号，再且仅发一次。
    if (!approved()) return;
    const starting: QueueItem = {...item, taskId, status: 'starting'};
    replace(starting);
    try {
      await io.submitQueued(starting);
    } catch (error) {
      if (pendingItem(queue) !== starting) return;
      if (error instanceof QueueRejected) {
        replace(item, 'paused', error.message);
        report(queue);
      } else unsure(starting, '未收到可确认的启动回执。本项可能已经开始，请先核对。');
      return;
    }
    if (pendingItem(queue) !== starting) return;
    replace({...starting, status: 'active'}, queue.mode, queue.message);
    void check();
  }

  function start() {
    if (queue.mode === 'running' || pendingItem(queue) || !hasWaiting(queue.items)) return;
    const token = ++approval;
    update({items: queue.items, mode: 'running'});
    report();
    void advance(token);
  }

  function pause() {
    if (queue.mode !== 'running') return;
    approval++;
    update({...queue, mode: 'paused', message: pendingItem(queue)
      ? '已暂停后续任务。当前任务会继续，可进入任务页停止。' : '已暂停，尚未提交的需求不会发送。'});
  }

  return {
    snapshot: () => queue,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setReporter(handler: Report) { report = handler; },
    owns(taskId: string) { return queue.items.some(item => item.taskId === taskId); },
    add(item: QueueItem) {
      if (queue.mode === 'running' || pendingItem(queue)?.status === 'uncertain' ||
          item.status !== 'waiting' || item.taskId || queue.items.some(value => value.id === item.id)) return false;
      const base = queue.mode === 'done' ? emptyQueue() : queue;
      if (!base.items.length) report();
      update({...base, items: [...base.items, structuredClone(item)]});
      return true;
    },
    start, pause,
    poll: () => check(),
    check: () => check(true),
    move(id: string, offset: -1 | 1) { update(moveWaiting(queue, id, offset)); },
    remove(id: string) {
      const next = removeWaiting(queue, id);
      if (next !== queue) {
        update(next);
        if (!next.items.length || next.mode === 'done') report();
      }
    },
    clear() {
      if (queue.mode !== 'done') return;
      update(emptyQueue());
      report();
    },
    abandon() {
      if (pendingItem(queue)?.status !== 'uncertain') return;
      approval++;
      update(emptyQueue());
      report();
    },
  };
}
export type QueueRunner = ReturnType<typeof createQueueRunner>;
