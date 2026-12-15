import { cannotRecommend } from '../shared/automatic';
import type { WebIteration, WebVersions } from '../shared/web-versions';

export const originals = ['A', 'B', 'C'];
export const labels: Record<WebIteration['status'], string> = {
  running: '正在优化', verifying: '正在本机检查交互与页面', cancelling: '正在停止', succeeded: '已完成',
  failed: '优化未通过', cancelled: '已停止', interrupted: '优化中断',
};
export const inProgress = (item: WebIteration) => ['running', 'verifying', 'cancelling'].includes(item.status);
export const usable = (item: WebIteration) => item.status === 'succeeded' && !!item.check && !cannotRecommend(item.check);

export function label(versions: WebVersions, id: string) {
  if (originals.includes(id)) return '方案 ' + id;
  const iteration = versions.iterations.find(item => item.id === id);
  return iteration ? '优化 ' + iteration.number : '未知版本';
}
