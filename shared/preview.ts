import type { AutomaticResult } from './automatic.ts'
import type { Advice } from './advice.ts'
import type { Recommendation, VisualSize } from './visual.ts'
import type { WebVersions } from './web-versions.ts'
import type { ProjectTrialTarget } from './project-trial.ts'
import type { LocalReport } from './local-checks.ts'

// 客户端只收到预览所需的静态内容，任何响应中的标记和样式都必须视为不可信。
export interface PreviewSource {
  candidateId: string
  executionId: string
  slot: string
  entry: string
  html: string
  styles: Record<string, string>
  images: Record<string, string>
  snapshotHash: string
  projectTrial?: ProjectTrialTarget
  componentId?: string
  componentStyles?: string
  componentEntry?: string
  componentNotice?: string
}

export type PreviewItem = PreviewSource | { candidateId: string; executionId: string; slot: string; error: string; snapshotHash?: string }
export interface PreviewReviews {
  code?: Advice
  visual?: Advice & {size: VisualSize}
}
export interface PreviewResponse {
  competitionId: string
  runId: string | null
  items: PreviewItem[]
  localReports?: LocalReport[]
  priorReports?: LocalReport[]
  automatic?: AutomaticResult
  reviews?: PreviewReviews
  recommendation?: Recommendation
  versions?: WebVersions
}

// 两端用同一套资源定位规则。路径只用于查找预先收集的文件，不交由浏览器请求。
export function previewPath(from: string, reference: string): string | undefined {
  if (!reference || reference.length > 1024 || reference.trim() !== reference) return
  let path: string
  try { path = decodeURIComponent(reference.split(/[?#]/, 1)[0]) } catch { return }
  const parts = path.split('/')
  while (parts[0] === '.') parts.shift()
  const names = [...from.split('/').slice(0, -1), ...parts]
  if (!parts.length || names.length > 32 || names.some(name => !name || name.length > 240 ||
    name.startsWith('.') || /[. ]$|[\x00-\x1f\x7f\\<>:"|?*%#]/.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))) return
  return names.join('/')
}

export function inspectionVersion(items: Pick<PreviewItem, 'candidateId' | 'executionId' | 'snapshotHash'>[]): string | undefined {
  if (items.length < 2 || items.some(item => !item.snapshotHash)) return
  // 包含执行标识，避免同样的文件内容在不同执行或不同任务间复用建议。
  return JSON.stringify(items.map(item => [item.candidateId, item.executionId, item.snapshotHash]))
}

export function previewVersion(items: PreviewItem[]): string | undefined {
  // 即使快照可核对，无法打开的页面也只展示检查记录，不能用于点评或偏好投票。
  if (!items.some(item => 'error' in item)) return inspectionVersion(items)
}

const sensitive = /(?:^|[-_.])(?:secrets?|credentials?|passwords?|tokens?|private|id_rsa|id_ed25519|auth|keychain|keystore|env|pem|pfx|p12|jks|key|node_modules)(?:[-_.]|$)/i
export const allowedPreviewPath = (name: string) => name.length <= 512 && !name.includes('\ufffd') && previewPath('', name) === name
  && !name.split('/').some(part => sensitive.test(part))

export type ComponentAction = {type: 'click'; id: number} | {type: 'change'; id: number; value?: string; checked?: boolean}
export type ComponentFrame = {html: string; revision: number}

// 手动试用和视觉评审共用同一份页面结构及样式引用，评审中的 frame 从初始状态独立生成。
export function componentPageSource(source: PreviewSource, frame: ComponentFrame, css: string): PreviewSource {
  return {...source, entry: 'component.html', styles: {'component.css': css},
    html: '<link rel="stylesheet" href="component.css">' + frame.html}
}
