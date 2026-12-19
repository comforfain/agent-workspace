import { useCallback, useEffect, useRef, useState } from 'react';
import { api, combineEvents, type RunEvent, type Session, type Workspace } from './api';

export function useWorkspace(sessionId: string | null, onExit: () => void) {
  const exit = useRef(onExit);
  exit.current = onExit;
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [connection, setConnection] = useState<'connecting' | 'online' | 'offline'>('connecting');
  const [loadError, setLoadError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const selectedId = useRef(sessionId);
  selectedId.current = sessionId;
  const latest = useRef(0);
  const historySequence = useRef(0);

  const refresh = useCallback(async () => {
    const sequence = ++latest.current;
    try {
      const value = await api<Workspace>('/state');
      if (sequence !== latest.current) return;
      setWorkspace(value);
      setLoadError('');
    } catch (reason) {
      if (sequence === latest.current) setLoadError(reason instanceof Error ? reason.message : '工作台加载失败');
    }
  }, []);

  const refreshHistory = useCallback(async () => {
    const id = selectedId.current;
    if (!id) return;
    const sequence = ++historySequence.current;
    try {
      const detail = await api<{ session: Session; events: RunEvent[] }>('/sessions/' + encodeURIComponent(id));
      if (selectedId.current !== id || historySequence.current !== sequence) return;
      // 历史响应与推送可能交错返回，按持久化事件编号合并。
      setEvents(current => combineEvents(current.filter(event => event.sessionId === id), detail.events));
      setHistoryError('');
    } catch (reason) {
      if (selectedId.current === id && historySequence.current === sequence) {
        setHistoryError(reason instanceof Error ? reason.message : '会话历史加载失败');
      }
    }
  }, []);

  useEffect(() => {
    setEvents(current => current.filter(event => event.sessionId === sessionId));
    setHistoryError('');
    void refreshHistory();
  }, [sessionId, refreshHistory]);

  useEffect(() => {
    let stopped = false;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let delay = 750;
    function connect() {
      if (stopped) return;
      const url = new URL('/api/events', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);
      socket.onopen = () => {
        if (stopped) return;
        delay = 750;
        setConnection('online');
        void refresh();
        void refreshHistory();
        window.dispatchEvent(new Event('workspace-state'));
      };
      socket.onmessage = message => {
        if (stopped) return;
        let frame;
        try { frame = JSON.parse(message.data); } catch { return; }
        if (frame?.type === 'workspace-exit') {
          // 其他标签页确认了退出。不把这次断开当成网络故障。
          stopped = true;
          exit.current();
          return;
        }
        if (frame?.type === 'state') {
          void refresh();
          window.dispatchEvent(new Event('workspace-state'));
        }
        if (frame?.type === 'event' && frame.event?.sessionId === selectedId.current) {
          setEvents(current => combineEvents(current.filter(event => event.sessionId === frame.event.sessionId), [frame.event]));
        }
      };
      socket.onclose = () => {
        if (stopped) return;
        // 断线后可能接入另一版工作台，不能沿用上一次连接的验收权限。
        ++latest.current;
        setWorkspace(current => current?.canCheckResult || current?.canSummarizeResult || current?.canStartSolo || current?.canDiscuss || current?.canChooseChatModel
          ? {...current, canCheckResult:undefined, canSummarizeResult:undefined, canStartSolo:undefined, canDiscuss:undefined, canChooseChatModel:undefined} : current);
        setConnection('offline');
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      };
    }
    void refresh();
    connect();
    const fallback = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) {
        void refresh();
        void refreshHistory();
      }
    }, 5000);
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(fallback);
      socket.close();
      ++latest.current;
      ++historySequence.current;
    };
  }, [refresh, refreshHistory]);

  return {
    workspace, setWorkspace, events: events.filter(event => event.sessionId === sessionId),
    connection, error: loadError || historyError, refresh, refreshHistory,
  };
}
