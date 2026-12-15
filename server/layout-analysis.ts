import { randomUUID } from 'node:crypto'
import type { LayoutIssue, LayoutReport, LayoutSample, LayoutScreens } from '../shared/layout.ts'
import type { PreviewSource } from '../shared/preview.ts'
import { visualSizes, type VisualSize } from '../shared/visual.ts'
import { httpError } from './http-input.ts'
import { firstScreen } from './visual-review.ts'

export type LayoutMeasure = (sources: PreviewSource[], size: VisualSize, signal: AbortSignal) => Promise<LayoutSample[]>
type Page = Parameters<typeof firstScreen>[0]
type Kind = LayoutIssue['kind']
const kinds: Kind[] = ['overflow', 'clipped', 'orphan', 'small', 'contrast']
const labels: Record<Kind, string> = {
  overflow: '内容超出屏幕宽度', clipped: '内容跨过首屏底边', orphan: '标题末行只剩一个字',
  small: '文字小于 12px', contrast: '文字与背景对比偏低',
}
const fixes: Record<Kind, string> = {
  overflow: '让内容适应屏幕宽度，消除横向溢出',
  clipped: '压缩非必要的上下留白，让首屏边缘的控件和列表项完整显示',
  orphan: '调整标题可用宽度或字号，避免末行只剩一个字',
  small: '将主要提示、标签和状态文字调整到至少 12px',
  contrast: '提高文字与背景的对比度',
}
const count = (sample: LayoutSample, key: Kind) => sample.issues.find(issue => issue.kind === key)?.count ?? 0

function instructions(before: LayoutSample) {
  const {width, height} = visualSizes.desktop
  const changes = kinds.filter(key => count(before, key)).map(key => fixes[key])
  if (!changes.length) return ''
  return '电脑 ' + width + '×' + height + ' 请' + changes.join('，') + '。' +
    '优先只改已有 CSS，保留文字、任务顺序、功能和配色风格。放大文字时同时调整间距和列宽，确保原来可见的标题、操作和列表项仍完整显示在首屏。不要用隐藏、截断内容或整体缩放的方式消除提示。'
}

// 历史记录可能还带有其他尺寸。只比较电脑首屏，缺少电脑记录时不能用其他尺寸补齐。
export function layoutReport(before: LayoutScreens, after?: LayoutScreens): LayoutReport {
  if (!before?.desktop || (after && !after.desktop)) throw httpError(409, '缺少电脑首屏数据，请重新检查排版。')
  const old = before.desktop, next = after?.desktop
  const suggestion = instructions(old)
  const report = (verdict: LayoutReport['verdict'], summary: string, reasons: string[]): LayoutReport => ({
    before: {desktop: old}, ...(next && {after: {desktop: next}}), verdict, summary, reasons, suggestion, fingerprint: '',
  })
  const risks: string[] = [], gains: string[] = [], remaining: string[] = []
  if (next) {
    if (next.controls < old.controls) risks.push('电脑首屏可见的操作控件减少了。')
    if (next.headings < old.headings) risks.push('电脑首屏可见的标题减少了。')
    if (next.textLength < old.textLength * 0.9) risks.push('电脑首屏能看到的文字明显减少。')
  }
  for (const kind of kinds) {
    const from = count(old, kind), to = next ? count(next, kind) : from
    if (to === from && !to) continue
    const description = labels[kind]
    if (to === from) remaining.push('电脑首屏有 ' + to + ' 处' + description + '。')
    else if (to > from) risks.push('电脑首屏新增 ' + (to - from) + ' 处' + description + '。')
    else if (kind === 'orphan' && !to) gains.push('电脑首屏的标题末行不再只有一个字。')
    else gains.push('电脑首屏「' + description + '」从 ' + from + ' 处减到 ' + to + ' 处。')
  }
  if (!next) return suggestion
    ? report('fix', '当前版本有可以改善的排版细节', remaining)
    : report('clear', '电脑首屏未发现明显排版问题', [])
  const reasons = [...risks, ...gains, ...remaining]
  if (risks.length) return report('keep', '建议保留原版，新版出现了新的排版风险', reasons)
  if (gains.length && !count(next, 'clipped') && !count(next, 'overflow')) {
    return report('better', '建议采用新版，首屏排版有改善', reasons)
  }
  return report('uncertain', '暂时无法推荐新版，建议对照预览', reasons.length ? reasons : ['两版均未发现明显排版问题。'])
}

export async function inspectLayout(pages: Page[], measure: LayoutMeasure, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(45_000)])
  try {
    signal.throwIfAborted()
    if (pages.length < 1 || pages.length > 2) throw new Error()
    const sources = await Promise.all(pages.map(page => firstScreen(page, signal)))
    signal.throwIfAborted()
    const samples = await measure(sources, 'desktop', signal)
    signal.throwIfAborted()
    if (samples.length !== pages.length || pages.some((_, i) => !samples[i]?.controls && !samples[i]?.textLength)) throw new Error()
    return layoutReport({desktop: samples[0]}, samples[1] && {desktop: samples[1]})
  } catch {
    parent.throwIfAborted()
    throw httpError(409, '未能读取电脑首屏，请检查本机 Chrome 或 Edge 和网页预览后再试。')
  }
}

// 只缓存固定模板生成的建议，避免浏览器提交自定义检查结果。重新采纳或开启一轮优化即变更 revision。
export class LayoutSuggestions {
  private prepared = new Map<string, {token: string; binding: string; text: string; expires: number}>()

  prepare(id: string, binding: string, report: LayoutReport) {
    this.prepared.delete(id)
    if (!report.suggestion) return report
    const token = randomUUID()
    if (this.prepared.size >= 16) this.prepared.delete(this.prepared.keys().next().value!)
    this.prepared.set(id, {token, binding, text: report.suggestion, expires: Date.now() + 10 * 60_000})
    return {...report, fingerprint: token}
  }

  read(id: string, binding: string, fingerprint: string) {
    const entry = this.prepared.get(id)
    if (!entry || entry.expires <= Date.now() || entry.binding !== binding || entry.token !== fingerprint) {
      throw httpError(409, '排版建议已失效，请重新检查当前采纳版。')
    }
    return entry.text
  }
}
