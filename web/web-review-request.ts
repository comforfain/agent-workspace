import type { AdviceResponse } from '../shared/advice.ts'
import type { Recommendation } from '../shared/visual.ts'
import { api } from './api.ts'

type Replies = {code: AdviceResponse; visual: AdviceResponse; recommendation: {recommendation: Recommendation}}
const labels = {code: '代码点评', visual: '视觉评审', recommendation: '综合推荐'}

// 只包住已确认发送给模型的请求。断线时服务端可能已经保存结果，不能补发，也不能替用户清空试用操作。
export async function requestWebReview<K extends keyof Replies>(taskId: string, kind: K, body: object, signal: AbortSignal) {
  const path = '/tasks/' + encodeURIComponent(taskId) + '/preview/' + (kind === 'code' ? '' : kind + '/') + 'advice'
  try {
    const reply = await api<Replies[K]>(path, body, signal)
    if (reply && typeof reply === 'object' && (kind === 'recommendation'
      ? 'recommendation' in reply && reply.recommendation
      : 'advice' in reply && reply.advice)) return reply
  } catch (reason) {
    if (signal.aborted || (reason instanceof Error && 'status' in reason)) throw reason
  }
  const board = kind === 'recommendation' ? '对比三版网页' : '网页预览'
  const originals = kind === 'recommendation' ? '如果正在对比优化前后，先点「查看原始三版」。' : ''
  throw new Error('没收到' + labels[kind] + '，工作台可能已保留结果。' + originals +
    '请在「' + board + '」点刷新图标「重新读取」查看已有结果。重新读取会清空试用操作，不消耗额度。再次确认评审会使用 AI 额度。')
}
