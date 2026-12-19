import { createHash } from 'node:crypto'
import { httpError } from './http-input.ts'

// 已有网页任务继续按原算法取回。普通任务另用一组输入，避免同号请求跨入口命中。
export function taskKey(kind: 'automatic' | 'manual' | 'continue' | 'repair-applied', projectId: string, requestId: unknown) {
  if (typeof requestId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId)) {
    throw httpError(400, '缺少有效的启动请求编号。')
  }
  const parts = kind === 'automatic' ? [projectId, requestId] : [kind, projectId, requestId]
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  // v8 的第四段以 a 开头，留出 applied-repair.ts 使用的修复任务标识。
  return [digest.slice(0, 8), digest.slice(8, 12), '8' + digest.slice(13, 16),
    'a' + digest.slice(17, 20), digest.slice(20, 32)].join('-')
}
