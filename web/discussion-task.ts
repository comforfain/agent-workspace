import type {Project, RunEvent, Session} from './api.ts';
import type {ChatSource} from './chat-task.ts';
import {discussionItems} from './discussion-items.ts';

export type DiscussionRound = {question: RunEvent; answers: RunEvent[]};

// 服务端为每条助手事件写入 slot，只有工作台自己的收尾事件没有 slot。
// 单独核对每轮的结尾，避免把最后一次会话的成功状态套到早先中断的讨论上。
export function completedDiscussions(events: readonly RunEvent[], sessionId: string) {
  const rounds = new Map<number, DiscussionRound>();
  let current: DiscussionRound | undefined;
  let heardB = false;
  for (const event of events) {
    if (event.sessionId !== sessionId || !event.runId.startsWith('discussion:')) continue;
    if (event.kind === 'user') {
      current = event.text.trim() ? {question:event, answers:[]} : undefined;
      heardB = false;
      continue;
    }
    if (!current || current.question.runId !== event.runId) continue;
    if (event.kind === 'error') {
      current = undefined;
    } else if (event.kind === 'assistant' && event.text.trim()) {
      if (event.slot === 'B' && current.answers.length) heardB = true;
      else if (event.slot !== 'A' || heardB) { current = undefined; continue; }
      current.answers.push(event);
    } else if (event.kind === 'info' && !event.slot) {
      if (heardB && event.text === '本轮执行完成。') rounds.set(event.id, current);
      current = undefined;
    }
  }
  return rounds;
}

// 点击后才整理这轮的可见回答。任务初值只有用户原话，建议必须由用户选入。
export function discussionSource(project: Project, session: Session, round: DiscussionRound): ChatSource | undefined {
  const {question, answers} = round;
  if (session.projectId !== project.id || session.workspacePath || question.sessionId !== session.id ||
      answers.some(item => item.sessionId !== session.id || item.runId !== question.runId)) return;
  return {projectId:project.id, path:project.path, draftKey:session.id, fromWorkspace:false,
    text:question.text, messageId:question.id, discussion:{runId:question.runId, ...discussionItems(answers)}};
}

const fallback = new Map<string,string>();
const linkKey = (projectId:string, sessionId:string, runId:string) =>
  'agent-workspace.discussion-task.' + JSON.stringify([projectId, sessionId, runId]);

// 关联只存任务编号，不把两人的回答再存一份。
export function rememberDiscussionTask(source: ChatSource, taskId: string) {
  if (!source.discussion) return;
  const key = linkKey(source.projectId, source.draftKey, source.discussion.runId);
  try { sessionStorage.setItem(key,taskId); fallback.delete(key); }
  catch { fallback.set(key,taskId); }
}

export function readDiscussionTask(projectId: string, {question}: DiscussionRound) {
  const key = linkKey(projectId,question.sessionId,question.runId);
  if (fallback.has(key)) return fallback.get(key);
  try { return sessionStorage.getItem(key) || undefined; }
  catch { return undefined; }
}
