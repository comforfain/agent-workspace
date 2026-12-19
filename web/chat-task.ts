import type {Project, RunEvent, Session, Slot} from './api.ts';
import {needsProjectChoice} from './chat-intent.ts';
import type {ChatModelPreferences} from './chat-model-preferences.ts';
import type {DiscussionItem} from './discussion-items.ts';

export type ChatTaskMode = 'auto' | 'pair' | 'compare';
export type ChatMode = 'solo' | 'discussion' | ChatTaskMode;
export function isTaskMode(mode: ChatMode): mode is ChatTaskMode {
  return mode === 'auto' || mode === 'pair' || mode === 'compare';
}

// 任务模式只能打开核对页。即使从快捷键提交，也不能把需求先发成一条聊天消息。
export function messageBody(mode: ChatMode, text: string, slot: Slot, choices: ChatModelPreferences, agentId: string) {
  if (isTaskMode(mode)) return;
  if (mode === 'discussion') return {text, discussion: {A: choices.A ?? {agentId}, B: choices.B ?? {agentId}}};
  return {text, assignment: choices[slot]};
}

export type ChatSource = {
  projectId: string; path: string; draftKey: string; text: string;
  fromWorkspace: boolean; messageId?: number; mode?: ChatTaskMode;
  discussion?: {runId: string; items: DiscussionItem[]; omitted: boolean};
};
export type ChatTaskLink = {source: ChatSource; taskId: string};

// 只读取本人在当前会话写的文字。最后一条是普通问题时，不回溯更早的修改要求。
export function chatSource(project: Project | undefined, draftKey: string, prompt: string,
  session: Pick<Session,'id'|'projectId'|'workspacePath'> | undefined, events: RunEvent[],
  mode?: ChatTaskMode): ChatSource | undefined {
  if (!project || (session && session.projectId !== project.id)) return;
  const owner = {projectId:project.id, path:project.path, draftKey, fromWorkspace:!!session?.workspacePath, ...(mode && {mode})};
  if (prompt.trim()) return {...owner, text:prompt};
  // 自动协作可直接进入确认页，只接受这次写下的内容，不从历史消息猜任务。
  if (!session || mode === 'auto') return;
  const last = events.findLast(item => item.sessionId === session.id && item.kind === 'user' && item.text.trim());
  if (last && needsProjectChoice(last.text)) return {...owner, text:last.text, messageId:last.id};
}

export function sourceKey(source: ChatSource) {
  return JSON.stringify([source.projectId,source.path,source.draftKey,source.fromWorkspace,source.messageId ?? null,
    ...(source.mode ? [source.mode] : []), ...(source.discussion ? [source.discussion.runId] : [])]);
}

// 返回聊天后仍能找到刚建的任务。文字或来源变了，都不能沿用旧关联。
export function linkedTask(source: ChatSource | undefined, link: ChatTaskLink | undefined) {
  if (source && link && source.text === link.source.text && sourceKey(source) === sourceKey(link.source)) return link.taskId;
}

export function composerAction(prompt: string, linked: boolean, canSend: boolean, busy: boolean, running: boolean,
  mode: ChatMode = 'solo') {
  if (busy || running || !prompt.trim()) return 'none';
  if (isTaskMode(mode)) return linked ? 'resume' : 'prepare';
  if (mode === 'discussion') return canSend ? 'send' : 'none';
  if (linked) return 'resume';
  if (needsProjectChoice(prompt)) return 'prepare';
  return canSend ? 'send' : 'none';
}
