import { useEffect, useMemo, useRef, useState } from 'react';
import { taskReader, type TaskResource } from './task-resource';
import type { Task } from './task-history';
import type { AppliedRepair } from '../shared/follow-up';

export const dateFormat = new Intl.DateTimeFormat('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
export const taskPath = (id: string) => '/tasks/' + encodeURIComponent(id);

export function useDraft(key: string, fallback = '', initial?: string): [string, (value: string) => void] {
  const storageKey = 'agent-workspace.task.' + key;
  const [value, setValue] = useState(() => {
    if (initial !== undefined) return initial;
    try { return sessionStorage.getItem(storageKey) ?? fallback; } catch { return fallback; }
  });
  useEffect(() => {
    if (initial === undefined) return;
    try {
      if (initial === fallback) sessionStorage.removeItem(storageKey);
      else sessionStorage.setItem(storageKey, initial);
    } catch { /* 禁用存储时使用本页状态。 */ }
  }, [initial, storageKey, fallback]);
  function change(next: string) {
    setValue(next);
    try {
      if (next === fallback) sessionStorage.removeItem(storageKey);
      else sessionStorage.setItem(storageKey, next);
    } catch { /* 当前标签页仍保留草稿。 */ }
  }
  return [value, change];
}

export function useTaskResource<T>(path: string) {
  const [resource, setResource] = useState<TaskResource<T>>();
  const reader = useMemo(() => taskReader<T>(path,setResource),[path]);
  useEffect(() => {
    reader.start();
    window.addEventListener('workspace-state', reader.refresh);
    window.addEventListener('focus', reader.refresh);
    return () => {
      reader.stop();
      window.removeEventListener('workspace-state', reader.refresh);
      window.removeEventListener('focus', reader.refresh);
    };
  }, [reader]);
  const current = resource?.path === path ? resource : undefined;
  return {data:current?.data ?? null,error:current?.error ?? '',syncedAt:current?.syncedAt,
    retryAfter:current?.retryAfter,refresh:reader.refresh,update:reader.update};
}

export function useTaskAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function run<T>(request: () => Promise<T>, done: (value: T) => void, recover?: () => void) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await request();
      // 切项目或切任务后，旧响应不能替用户打开另一个会话。
      if (mounted.current) done(result);
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : '操作失败。');
        recover?.();
      }
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return {busy, error, run, clearError: () => setError('')};
}

// 等本次读取结束再排下一次，避免慢请求堆积。
export function useTaskPolling(active: boolean, refresh: () => Promise<void>, delay = 1800) {
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    async function poll() {
      await refresh();
      if (!stopped) timer = window.setTimeout(poll, delay);
    }
    let timer = window.setTimeout(poll, delay);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [active, refresh, delay]);
}

export function useTaskInfo(id: string) {
  return useTaskResource<Task & {appliedRepair?:AppliedRepair}>(taskPath(id));
}
