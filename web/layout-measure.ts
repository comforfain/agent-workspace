import type { LayoutIssue, LayoutSample } from '../shared/layout'

// 只处理完全不透明的纯色，不给渐变、背景图片、混色或半透明文字估算对比度。
function luminance(value: string) {
  const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value)
  if (!rgb) return
  const [r, g, b] = rgb.slice(1).map(channel => {
    const v = Number(channel) / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function lowContrast(element: Element, style: CSSStyleDeclaration, font: number) {
  const ink = luminance(style.color)
  if (ink == null || style.textShadow !== 'none' || style.webkitTextFillColor !== style.color) return false
  let paper: number | undefined
  for (let node: Element | null = element; node; node = node.parentElement) {
    const s = getComputedStyle(node)
    if (s.opacity !== '1' || s.mixBlendMode !== 'normal' || s.filter !== 'none' || s.backdropFilter !== 'none') return false
    if (paper != null) continue
    if (s.backgroundImage !== 'none') return false
    if (s.backgroundColor === 'rgba(0, 0, 0, 0)') continue
    paper = luminance(s.backgroundColor)
    if (paper == null) return false
  }
  if (paper == null) return false
  const large = font >= 24 || (font >= 18.66 && Number(style.fontWeight) >= 700)
  return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05) < (large ? 3 : 4.5)
}

// 跨 span 查找最后两个有效字的实际行框。忽略句号、装饰符号以及隐藏的标题副本。
function orphan(nodes: Text[], range: Range) {
  let last: DOMRect | undefined
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]
    const chars = [...node.data.slice(-256).matchAll(/[\p{L}\p{N}]/gu)]
    for (let j = chars.length - 1; j >= 0; j--) {
      const char = chars[j]
      if (!last && !/\p{Script=Han}/u.test(char[0])) return false
      const offset = Math.max(0, node.length - 256) + char.index
      range.setStart(node, offset)
      range.setEnd(node, offset + char[0].length)
      const rect = range.getBoundingClientRect()
      if (!rect.width || !rect.height) continue
      if (last) return last.top >= rect.bottom - Math.min(rect.height, last.height) * 0.2
      last = rect
    }
  }
  return false
}

const rows = 'li, tr, [role="listitem"], [role="row"], .task-row, label'
const controls = 'button, input, select, textarea, [role="button"], [role="checkbox"]'
const titles = 'h1,h2,h3,h4,h5,h6,[role="heading"]'
const functionalContent = `${rows}, ${controls}, ${titles}, ul, ol, dl, menu, table, form, fieldset, a, details,
  summary, output, progress, meter, [aria-live], [data-aw-click], [data-aw-change],
  [role]:not([role="contentinfo"],[role="main"],[role="presentation"],[role="none"])`

// 只放过可滚动到的普通页脚文字。功能区、悬浮层或内容实际被容器裁掉时仍要报告。
function canScrollIntoView(el: Element, box: DOMRect) {
  const doc = el.ownerDocument
  let scrollable = false
  for (let node: Element | null = el; node; node = node.parentElement) {
    const {position, overflowY} = getComputedStyle(node)
    if (position === 'fixed' || position === 'sticky' || position === 'absolute') return false
    if (scrollable) continue
    if (overflowY === 'hidden' || overflowY === 'clip') {
      if (node === doc.body || node === doc.documentElement || node.getBoundingClientRect().bottom < box.bottom) return false
    } else if (overflowY === 'auto' || overflowY === 'scroll' || node === doc.scrollingElement) {
      scrollable = node.scrollHeight > node.clientHeight
    }
  }
  return scrollable
}

export function sampleLayout(doc: Document): LayoutSample {
  const {innerWidth: width, innerHeight: height} = doc.defaultView!
  const headings = new Map<Element, Text[]>()
  const counts = {orphan: 0, clipped: 0, overflow: 0, small: 0, contrast: 0}
  const clipping = new Set<Element>()
  const checkedText = new Set<Element>()
  const plainFooters = new Map<Element, boolean>()
  let controlCount = 0, textLength = 0
  const onScreen = (box: DOMRect) => box.width > 0 && box.height > 0 && box.top < height && box.bottom > 0 &&
    box.left < width && box.right > 0
  const visible = (el: Element) => !el.closest('[hidden],[aria-hidden="true"],style,svg,option') &&
    el.checkVisibility({opacityProperty: true, visibilityProperty: true})
  function checkBox(el: Element, box: DOMRect) {
    if (box.left < -1 || box.right > width + 1) counts.overflow = 1
    // 仅检查首屏下沿，正常滚动的长文、列表和大容器不算截断。卡片内多个元素只记一次。
    if (box.height <= 120 && box.top <= height - 2 && box.bottom > height + 1) {
      const footer = el.closest('footer')
      if (footer) {
        if (!plainFooters.has(footer)) {
          plainFooters.set(footer, !footer.closest(functionalContent) && !footer.querySelector(functionalContent))
        }
        if (plainFooters.get(footer) && canScrollIntoView(el, box)) return
      }
      clipping.add(el.closest('li, tr, [role="listitem"], [role="row"], .task-row') ?? el.closest('label') ?? el)
    }
  }
  for (const el of doc.body.querySelectorAll(rows + ', ' + controls)) {
    const bounds = el.getBoundingClientRect()
    if (!onScreen(bounds) || !visible(el)) continue
    if (el.matches(controls)) controlCount++
    checkBox(el, bounds)
  }
  const range = doc.createRange()
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement!
    const content = (node as Text).data.trim()
    if (!content || !visible(el)) continue
    range.selectNodeContents(node)
    const rects = [...range.getClientRects()].filter(onScreen)
    if (!rects.length) continue
    textLength += content.length
    for (const rect of rects) checkBox(el, rect)
    const heading = el.closest(titles)
    if (heading) {
      if (!headings.has(heading)) headings.set(heading, [])
      headings.get(heading)!.push(node as Text)
    }
    if (checkedText.has(el) || !/[\p{L}\p{N}]/u.test(content)) continue
    const style = getComputedStyle(el)
    const font = parseFloat(style.fontSize)
    // 跳过无障碍专用的像素小框及字距拉开的装饰性英文眉题。
    if (el.getBoundingClientRect().width <= 1 || (parseFloat(style.letterSpacing) > 0 && /^[A-Z\s.,/]+$/.test(content))) continue
    checkedText.add(el)
    if (font < 12) counts.small++
    if (lowContrast(el, style, font)) counts.contrast++
  }
  for (const nodes of headings.values()) if (orphan(nodes, range)) counts.orphan++
  counts.clipped = clipping.size
  const issues: LayoutIssue[] = []
  for (const kind of Object.keys(counts) as (keyof typeof counts)[]) {
    if (counts[kind]) issues.push({kind, count: counts[kind]})
  }
  return {headings: headings.size, controls: controlCount, textLength, issues}
}
