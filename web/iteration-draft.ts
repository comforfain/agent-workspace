import type { WebVersions } from '../shared/web-versions';
import { validTarget, type PickTarget } from './pick-target.ts';

export const requestLimit = 2000;

// 同一任务切回之前采纳的版本时找回草稿。不同任务、快照和起始版本不共用内容。
export function draftKey(taskId: string, competitionId: string, version: string, baseId: string) {
  return 'agent-workspace.improve.' + JSON.stringify([taskId, competitionId, version, baseId]);
}

export function readDraft(key: string): string {
  try {
    const text = sessionStorage.getItem(key);
    if (text && text.length <= requestLimit) return text;
  } catch { /* 禁止存储时仅使用当前页面的状态。 */ }
  return '';
}

export function saveDraft(key: string, text: string) {
  try {
    if (text) sessionStorage.setItem(key, text);
    else sessionStorage.removeItem(key);
  } catch { /* 不因草稿存储失败而阻止编辑。 */ }
}

export function readTarget(key: string): PickTarget | undefined {
  try {
    const saved = sessionStorage.getItem(key + '.target');
    if (!saved || saved.length > 512) return;
    const value: unknown = JSON.parse(saved);
    if (validTarget(value) && value.size === 'desktop' && !value.label) return value;
  } catch { /* 损坏或不可读的定位信息不能带入修改要求。 */ }
}

export function saveTarget(key: string, target?: PickTarget) {
  try {
    // 标题、按钮文案只在本次页面中显示，不持久化，也不拼进模型请求。
    if (target && target.size === 'desktop' && validTarget(target)) sessionStorage.setItem(key + '.target', JSON.stringify({...target, label: ''}));
    else sessionStorage.removeItem(key + '.target');
  } catch { /* 存储不可用时仍允许本次点选。 */ }
}

export function locationLine(target: PickTarget) {
  return '【点选位置 · 电脑 · ' + target.kind + '】' + target.path;
}

export function prepareRequest(text: string, target?: PickTarget) {
  if (!text.trim() || (target && (!validTarget(target) || target.size !== 'desktop'))) return;
  const combined = (target ? locationLine(target) + '\n' : '') + text.trim();
  if (combined.length <= requestLimit) return combined;
}

// 历史记录可能基于其他版本。只拆解工作台生成的定位行，复用时取正文，防止沿用旧路径。
export function splitRequest(text: string): {text: string; target?: PickTarget} {
  const match = /^【点选位置 · (手机|电脑) · ([^】\n]+)】([^\n]+)\n/.exec(text);
  if (match && text.slice(match[0].length).trim()) {
    const target = {kind: match[2], path: match[3], size: match[1] === '手机' ? 'phone' : 'desktop', label: ''};
    if (validTarget(target)) return {text: text.slice(match[0].length), target};
  }
  return {text};
}

export function appendRequest(current: string, addition: string) {
  if (!addition.trim() || ('\n' + current.trim() + '\n').includes('\n' + addition.trim() + '\n')) return current;
  const combined = current.trim() ? current + (current.endsWith('\n') ? '' : '\n') + addition : addition;
  return combined.length <= requestLimit ? combined : undefined;
}

// 只匹配本次提交后新增的那一条。旧记录中出现相同要求不表示这次已经受理。
export function receivedIteration(next: WebVersions, previousCount: number, baseId: string, request: string) {
  const item = next.iterations[previousCount];
  return item?.baseId === baseId && item.request === request.trim() ? item : undefined;
}
