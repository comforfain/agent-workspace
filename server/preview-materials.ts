import { allowedPreviewPath } from '../shared/preview.ts'
import { httpError } from './http-input.ts'
import type { readPreviewCandidate } from './preview-source.ts'

export const privateData = () => httpError(409, '变更涉及敏感路径、凭证或本机目录，已停止发送，请手动审查。')

export function checkText(value: string, roots: string[]) {
  const normalized = value.replaceAll('\\', '/').toLowerCase()
  if (roots.some(root => normalized.includes(root.replaceAll('\\', '/').toLowerCase()))
    || /(?:\b[a-z]:\/|\/(?:users|home|root)\/|\bfile:\/\/)/i.test(normalized)
    || /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[\w-]{15,}|gh[pousr]_\w{16,}|AKIA[A-Z0-9]{16})/i.test(value)
    || /(?:api[_-]?key|pass(?:word|wd)|secret|token|authorization)["']?\s*[:=]\s*["']?[^\s"']{5,}/i.test(value)) throw privateData()
}

export function checkPreviewText(value: string, roots: string[]) {
  checkText(value, roots)
  if (/data\s*:\s*image\//i.test(value)) throw httpError(409, '文本材料中含内嵌图片，已停止发送。')
}

// 融合和综合推荐共用同一份来源白名单。基准文件、交接、截图及无关资料不进入源码材料。
export function componentChanges(page: Awaited<ReturnType<typeof readPreviewCandidate>>, roots: string[]) {
  const {source, snapshot, component} = page
  if (!component) throw httpError(409, '每版都需要可试用的 React 组件。')
  const files = []
  checkPreviewText(component.entry, roots)
  for (const file of snapshot.files) {
    if (!allowedPreviewPath(file.path)) throw privateData()
    if (!Object.hasOwn(component.modules, file.path) && !Object.hasOwn(component.styles, file.path)) continue
    const content = component.modules[file.path] ?? component.styles[file.path]
    checkPreviewText(file.path, roots)
    checkPreviewText(content, roots)
    files.push({path: file.path, content})
  }
  if (!files.length) throw httpError(409, '没有可供比较的组件或样式改动。')
  return {slot: source.slot, entry: component.entry, files}
}
