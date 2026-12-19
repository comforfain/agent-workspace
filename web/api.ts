import type { AgentInfo } from '../shared/agents';

export type Slot = 'A' | 'B';
export type Status = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type Project = { id: string; name: string; path: string };
export type Session = {
  id: string; projectId: string; title: string; slot: Slot; status: Status;
  nativeSessionId: string | null; createdAt: string; updatedAt: string;
  workspacePath?: string;
};
export type Workspace = {
  projects: Project[]; sessions: Session[]; agents: AgentInfo[]; defaultAgentId: string;
  removedProjects?: Project[];
  canOpenFolder?: boolean;
  defaultProjectPath: string;
  canPickFolder?: boolean;
  canCheckResult?: boolean;
  canSummarizeResult?: boolean;
  canStartSolo?: boolean;
  canChooseChatModel?: boolean;
  canDiscuss?: boolean;
  canExitWorkspace?: boolean;
};
export type RunEvent = {
  id: number; sessionId: string; runId: string; kind: 'user' | 'assistant' | 'tool' | 'info' | 'error';
  slot?: Slot;
  text: string; createdAt: string;
};

export const statusText: Record<Status, string> = {
  idle: '等待消息', running: '执行中', succeeded: '本轮完成', failed: '执行失败', cancelled: '已取消', interrupted: '执行中断',
};

export async function api<T>(path: string, data?: unknown, signal?: AbortSignal, keepalive = false): Promise<T> {
  const response = await fetch(`/api${path}`, data === undefined ? { cache: 'no-store', signal } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal, keepalive,
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const reason = [payload?.message, payload?.error?.message, payload?.error].find(value => typeof value === 'string');
    throw Object.assign(new Error(reason || `本地服务返回 ${response.status}`), {status: response.status});
  }
  return response.json() as Promise<T>;
}

export function combineEvents(previous: RunEvent[], incoming: RunEvent[]) {
  const indexed = new Map(previous.map(event => [event.id, event]));
  for (const event of incoming) indexed.set(event.id, event);
  return [...indexed.values()].sort((a, b) => a.id - b.id);
}
