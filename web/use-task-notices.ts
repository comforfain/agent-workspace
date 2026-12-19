import {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import type {Competition} from '../server/competition-store';
import type {PairRun} from '../shared/pair';
import {api} from './api';
import {showDesktopNotice} from './desktop-notices';
import {queueSummary, type QueueState} from './task-queue';
import {
  automaticSample, collaborationSample, competitionSample, manualSample, markRead, observe, restoreBook, sameRun,
  type NoticeBook, type NoticeTask, type PairSummary, type Sample, type TaskNotice, type TaskWatch,
} from './task-notices';

const storageKey = 'agent-workspace.task-notices.v1';
const foreground = () => !document.hidden && document.hasFocus();
function initialBook() {
  try { return restoreBook(sessionStorage.getItem(storageKey)); }
  catch { return restoreBook(null); }
}

type Monitor = {
  sample: (sample?: Sample) => void;
  visit: (id: string) => () => void;
  discover: (id: string, projectId?: string) => void;
};
export const TaskMonitor = createContext<Monitor | null>(null);

export function useListedTasks(tasks?: NoticeTask[]) {
  const monitor = useContext(TaskMonitor);
  useEffect(() => {
    if (!monitor) return;
    for (const item of tasks ?? []) {
      if (item.automatic) monitor.sample(automaticSample(item));
    }
  }, [monitor, tasks]);
}

export function useViewedTask(task: NoticeTask | null) {
  const monitor = useContext(TaskMonitor);
  const id = task?.id;
  useEffect(() => {
    if (id && monitor) return monitor.visit(id);
  }, [monitor, id]);
  useEffect(() => {
    if (task) monitor?.sample(automaticSample(task));
  }, [monitor, task]);
}

type ManualResult = {competition?: Competition | null; pair?: PairRun | null};

export function useManualTracking(task: NoticeTask, record?: ManualResult | null) {
  const monitor = useContext(TaskMonitor);
  const sample = useCallback((value?: ManualResult | null) => {
    if (value) monitor?.sample(competitionSample(task, value.competition, value.pair));
  }, [monitor, task]);
  useEffect(() => { sample(record); }, [record, sample]);
  return sample;
}

export function useTaskNotices(queued: (taskId: string) => boolean) {
  const [book, setBook] = useState(initialBook);
  const current = useRef(book);
  const viewing = useRef('');
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<TaskNotice>();
  const dismiss = useCallback(() => setToast(undefined), []);
  const unread = book.items.filter(item => !item.read).length;

  const update = useCallback((next: NoticeBook) => {
    if (current.current === next) return;
    current.current = next;
    setBook(next);
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)); }
    catch { /* 存储受限时仍在当前页面提醒。 */ }
  }, []);
  const read = useCallback((taskId?: string) => update(markRead(current.current, taskId)), [update]);
  const show = useCallback(() => { setOpen(true); setToast(undefined); }, []);
  const queueReport = useCallback((queue?: QueueState) => {
    const before = current.current;
    const items = before.items.filter(item => item.kind !== 'queue');
    if (!queue?.items.length) {
      if (items.length !== before.items.length) update({...before, items});
      return;
    }
    const summary: TaskNotice = {
      projectId: queue.items[0].projectId, taskId: 'task-queue', title: queueSummary(queue),
      kind: 'queue', runId: queue.mode, result: queue.items.every(item => item.status === 'complete') ? 'complete' : 'attention',
      at: Date.now(), read: false,
    };
    update({...before, items: [summary, ...items].slice(0, 40)});
    setToast(summary);
    showDesktopNotice(show);
  }, [show, update]);
  const sample = useCallback((value?: Sample) => {
    if (!value) return;
    // 队列的首次自动执行共用一次总结。用户随后单独发起的续跑仍然独立提醒。
    if (value.watch.kind === 'automatic' && value.watch.runId === 'initial' && queued(value.watch.taskId)) return;
    const before = current.current;
    const here = viewing.current === value.watch.taskId && foreground();
    const after = observe(before, value, Date.now(), here);
    if (after === before) return;
    update(after);
    if (!value.result || here) return;
    setToast(after.items[0]);
    showDesktopNotice(show);
  }, [show, update, queued]);

  const monitor = useMemo<Monitor>(() => ({
    sample,
    visit(id) {
      viewing.current = id;
      if (foreground()) read(id);
      return () => { if (viewing.current === id) viewing.current = ''; };
    },
    discover(id, projectId) {
      // 即使启动回执到达前已切走，也只登记确实仍在运行的任务。幂等回执可能指向历史任务。
      void api<NoticeTask>('/tasks/' + encodeURIComponent(id)).then(task => {
        if (task.id === id && (!projectId || task.projectId === projectId)) sample(automaticSample(task));
      }).catch(() => { /* 打开详情或列表时也会登记，绝不重发启动请求。 */ });
    },
  }), [sample, read]);

  useEffect(() => {
    const original = document.title;
    if (unread) document.title = '(' + unread + ') ' + original;
    return () => { document.title = original; };
  }, [unread]);
  useEffect(() => {
    const onFocus = () => { if (viewing.current && foreground()) read(viewing.current); };
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('focus', onFocus);
    };
  }, [read]);

  useEffect(() => {
    if (!book.active.length) return;
    const controller = new AbortController();
    const pending = new Set<TaskWatch>();
    let timer: number | undefined;
    async function check(watch: TaskWatch) {
      // 详情页已有更密集的进度轮询。切走后才接管，避免逐项目读取历史和代码差异。
      if (pending.has(watch) || viewing.current === watch.taskId) return;
      pending.add(watch);
      try {
        const path = '/tasks/' + encodeURIComponent(watch.taskId);
        let value: Sample | undefined;
        if (watch.kind === 'automatic') {
          const task = await api<NoticeTask>(path, undefined, controller.signal);
          if (task.id !== watch.taskId || task.projectId !== watch.projectId) return;
          value = automaticSample(task);
        } else if (watch.kind === 'collaboration') {
          const {pair} = await api<{pair: PairSummary | null}>(path + '/pair?summary=1', undefined, controller.signal);
          value = collaborationSample(watch, pair);
          if (pair && (!value || pair.attempt < (watch.attempt ?? 0))) return;
        } else {
          const response = await api<{competition: Competition | null}>(path + '/competition', undefined, controller.signal);
          value = manualSample(watch, response.competition);
        }
        const latest = current.current;
        if (controller.signal.aborted || !latest.active.includes(watch)) return;
        if (value && sameRun(value.watch, watch)) sample(value);
        else {
          // 重启丢失自动流程，或执行编号已更替时，不从文件或旧记录猜测完成。
          update({...latest, active: latest.active.filter(item => item !== watch)});
          if (value && !value.result) sample(value);
        }
      } catch { /* 临时断线不算完成。保留监听，重连或定时再查。 */ }
      finally { pending.delete(watch); }
    }
    function checkAll() {
      for (const watch of book.active) void check(watch);
    }
    function schedule() {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; checkAll(); }, 250);
    }
    schedule();
    const fallback = window.setInterval(checkAll, 6000);
    window.addEventListener('workspace-state', schedule);
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      controller.abort();
      window.clearInterval(fallback);
      window.clearTimeout(timer);
      window.removeEventListener('workspace-state', schedule);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [book.active, sample, update]);

  return {
    monitor, queueReport, items: book.items, open, show, unread, read, close: () => setOpen(false),
    toast: !open && toast && book.items.some(item => !item.read && sameRun(item, toast)) ? toast : undefined,
    dismiss,
  };
}
