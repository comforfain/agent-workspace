import {createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {Project} from './api';
import {useTaskNotices} from './use-task-notices';
import {createQueueRunner, type QueueRunner} from './queue-runner';
import {pendingItem, type QueueItem, type QueueState} from './task-queue';
import {QueuePanel} from './queue-panel';
import {Glyph} from './workspace-art';
import './queue-workspace.css';

type QueueControl = {runner: QueueRunner; state: QueueState; show: () => void};
export const QueueContext = createContext<QueueControl | null>(null);

export function useQueueWorkspace() {
  const [runner] = useState(createQueueRunner);
  const state = useSyncExternalStore(runner.subscribe, runner.snapshot);
  const notices = useTaskNotices(runner.owns);
  const [open, setOpen] = useState(false);
  const {queueReport, read, dismiss} = notices;
  const show = useCallback(() => {
    read('task-queue');
    dismiss();
    setOpen(true);
  }, [read, dismiss]);

  useEffect(() => {
    runner.setReporter(queueReport);
    const pause = () => runner.pause();
    window.addEventListener('pagehide', pause);
    return () => {
      pause();
      runner.setReporter(() => {});
      window.removeEventListener('pagehide', pause);
    };
  }, [runner, queueReport]);
  const watching = pendingItem(state)?.status === 'active';
  useEffect(() => {
    if (!watching) return;
    const refresh = () => { void runner.poll(); };
    const timer = window.setInterval(refresh, 2800);
    window.addEventListener('workspace-state', refresh);
    window.addEventListener('focus', refresh);
    refresh();
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('workspace-state', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [watching, runner]);
  useEffect(() => {
    if (open) read('task-queue');
  }, [open, read, notices.items]);

  return {notices, open, close: () => setOpen(false), control: {runner, state, show}};
}

export function QueueShortcut({compact = false}: {compact?: boolean}) {
  const context = useContext(QueueContext);
  if (!context) return null;
  const {state: {items, mode}, show} = context;
  if (compact && !items.length) return null;
  const total = items.length;
  const label = mode === 'paused' ? '队列已暂停' : mode === 'done' ? '查看队列结果' :
    mode === 'running' ? '队列执行中' : '任务队列';
  const detail = total ? label + '，共 ' + total + ' 项' : label;
  return <button type="button" className={compact ? 'plain-icon queue-shortcut' : 'queue-link'}
    aria-label={compact ? '打开任务队列，' + total + ' 项' : detail} data-mode={mode} title={detail} onClick={show}>
    <Glyph name="layers"/>
    {!compact && <span>{label}{total > 0 && ' · ' + total}</span>}
  </button>;
}

export function QueueDialog({control: {runner, state}, projects, onView, close}: {
  control: QueueControl; projects: Project[]; onView: (item: QueueItem) => void; close: () => void;
}) {
  const node = useRef<HTMLDialogElement>(null);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    const modal = node.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  const uncertain = pendingItem(state)?.status === 'uncertain';
  return <dialog ref={node} aria-label="任务队列" className="queue-dialog"
    onCancel={e => {e.preventDefault(); close();}} onClick={e => {if (e.target === e.currentTarget) close();}}>
    <div className="queue-title">
      <Glyph name="layers"/><h2>任务队列</h2>
      <button type="button" className="plain-icon" aria-label="关闭任务队列" onClick={close}><Glyph name="close"/></button>
    </div>
    <QueuePanel queue={state} projects={projects} onMove={runner.move} onRemove={runner.remove}
      onClear={runner.clear} onStart={runner.start} onPause={runner.pause}
      onCheck={() => {setConfirm(false); void runner.check();}} onView={onView}/>
    {uncertain && <div className="queue-abandon">
      {confirm ? <>
        <p>本项可能已在运行。结束排队只清空本标签页的队列和待执行需求，不会停止或删除已提交的任务。请在项目任务中核对。</p>
        <button type="button" onClick={() => setConfirm(false)}>保留队列</button>
        <button type="button" onClick={() => {runner.abandon(); close();}}>确认结束排队</button>
      </> : <button type="button" onClick={() => setConfirm(true)}>无法核对，结束本次排队</button>}
    </div>}
  </dialog>;
}
