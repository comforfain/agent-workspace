import type { InteractionTrial } from '../shared/automatic.ts'
import type { ComponentAction } from '../shared/preview.ts'

type Kind = InteractionTrial['kind']
type Target = Pick<InteractionTrial, 'kind' | 'ordinal'> & { action: ComponentAction; field?: number; pressed: boolean }
type Option = { selected: boolean; disabled: boolean; value?: string; text: string }
type Node = {
  tag: string; hidden: boolean; disabled: boolean
  field?: number; options?: Option[]; option?: Option
  selectId?: number
}

const emptyTags = new Set(['br', 'hr', 'wbr', 'col', 'input', 'img'])
const omitted = new Set(('head script style base meta link template iframe object embed frame frameset noscript title ' +
  'audio video source track portal svg math').split(' '))
const controls = new Set(['input', 'button', 'textarea', 'select', 'meter', 'progress'])
const hiddenStyle = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?%?)\s*(?:!important\s*)?(?:;|$)/i
const label = '试用'
const feedback = ['class', 'style', 'disabled', 'aria-pressed', 'aria-checked', 'aria-selected', 'aria-expanded', 'aria-current', 'open']
const decode = (text: string) => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&')
const validId = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 10000000

// 只解析 component-dom.ts 序列化的带引号属性和转义文本。中间数据留在本机，
// 不把页面文字、选项值、事件编号或用户输入作为报告或 AI 评审内容。
export function inspectFrame(html: string) {
  const stack: Node[] = []
  const structure: string[] = []
  const fields: string[] = []
  const targets: Target[] = []
  const counts = new Map<Kind, number>()
  let content = false
  function offer(kind: Kind, action: ComponentAction, field?: number, pressed = false) {
    if (!validId(action.id)) return
    const ordinal = (counts.get(kind) ?? 0) + 1
    counts.set(kind, ordinal)
    targets.push({ kind, ordinal, action, field, pressed })
  }

  function finishSelect(node: Node) {
    const options = node.options!
    const current = options.find(item => item.selected) ?? options.find(item => !item.disabled)
    const value = (option: Option) => option.value ?? option.text
    fields[node.field!] = current ? value(current) : ''
    if (!node.selectId) return
    // 实际分发按值查找第一个选项。不选择有重名值或禁用分组中的选项。
    const seen = new Set<string>()
    for (const option of options) {
      const next = value(option)
      if (seen.has(next)) continue
      seen.add(next)
      if (option.disabled || next === fields[node.field!] || next.length > 1024) continue
      offer('select', { type: 'change', id: node.selectId, value: next }, node.field)
      break
    }
  }

  for (const [token, closing, name] of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)(?: [^<>]*)?>|[^<]+/gi)) {
    const parent = stack.at(-1)
    if (!name) {
      if (!parent?.hidden) {
        if (parent?.tag === 'textarea') fields[parent.field!] = decode(token)
        else {
          if (parent?.option) parent.option.text += decode(token)
          if (/[^\s\p{Cf}\p{Cc}]/u.test(token)) {
            content = true
            structure.push(token)
          }
        }
      }
      continue
    }
    if (closing) {
      const node = stack.pop()
      if (node && !node.hidden) {
        if (node.tag === 'select') finishSelect(node)
        structure.push('/' + node.tag)
      }
      continue
    }
    const tag = name.toLowerCase()
    const attrs: Record<string, string> = Object.create(null)
    for (const [, key, value] of token.matchAll(/ ([a-z][\w.-]*)="([^"]*)"/gi)) attrs[key.toLowerCase()] = value
    const type = (attrs.type ?? '').toLowerCase()
    const hidden = !!parent?.hidden || omitted.has(tag) || 'hidden' in attrs || attrs['aria-hidden'] === 'true' ||
      hiddenStyle.test(attrs.style ?? '') || tag === 'input' && /^(?:file|password|hidden|image)$/.test(type)
    const disabled = !!parent?.disabled || 'disabled' in attrs || 'inert' in attrs || attrs['aria-disabled'] === 'true'
    const node: Node = { tag, hidden, disabled }
    if (!emptyTags.has(tag)) stack.push(node)
    if (hidden) continue
    if (controls.has(tag)) content = true
    // 事件编号每帧重新分配，不是画面变化。表单值单独记账，排除控件自身的回显。
    structure.push(JSON.stringify([tag, type, ...feedback.map(key => attrs[key]),
      tag === 'progress' || tag === 'meter' ? attrs.value : undefined]))
    const changeId = Number(attrs['data-aw-change'])
    const editable = !disabled && !('readonly' in attrs) && !('multiple' in attrs) && attrs['aria-readonly'] !== 'true'
    if (tag === 'select') {
      node.options = []
      node.field = fields.push('') - 1
      if (editable) node.selectId = changeId
    } else if (tag === 'option') {
      const group = parent?.tag === 'optgroup' ? stack.at(-3) : parent
      node.option = { selected: 'selected' in attrs, disabled, text: '',
        value: 'value' in attrs ? decode(attrs.value) : undefined }
      group?.options?.push(node.option)
    } else if (tag === 'input' || tag === 'textarea') {
      const checkable = type === 'checkbox' || type === 'radio'
      const checked = 'checked' in attrs
      node.field = fields.push(checkable ? String(checked) : decode(attrs.value ?? '')) - 1
      if (!editable) continue
      if (checkable && !(type === 'radio' && checked)) {
        offer(type, { type: 'change', id: changeId, checked: !checked }, node.field)
      } else if (tag === 'textarea' || ['', 'text', 'search'].includes(type)) {
        offer('text', { type: 'change', id: changeId, value: label }, node.field)
      }
    } else if (!disabled && (tag === 'button' || attrs.role === 'button')) {
      offer('button', { type: 'click', id: Number(attrs['data-aw-click']) }, undefined, attrs['aria-pressed'] === 'true')
    }
  }
  for (const target of targets) {
    if (target.kind === 'text' && fields[target.field!] === label && target.action.type === 'change') target.action.value = '示例'
  }
  return { content, structure: JSON.stringify(structure), fields, targets }
}

// 先覆盖不同类型，再补同类控件。已选中的筛选按钮放到最后。
export function planTrials(targets: Target[]) {
  const sorted = [...targets.filter(t => !t.pressed), ...targets.filter(t => t.pressed)]
  const unique = new Map<Kind, Target>()
  for (const target of sorted) if (!unique.has(target.kind)) unique.set(target.kind, target)
  return [...unique.values(), ...sorted.filter(t => unique.get(t.kind) !== t)].slice(0, 3)
}

type Frame = ReturnType<typeof inspectFrame>

export function compareFrames(before: Frame, after: Frame, target: Target): InteractionTrial['outcome'] {
  if (!after.content) return 'empty'
  if (before.structure !== after.structure || before.fields.length !== after.fields.length ||
      before.fields.some((value, i) => i !== target.field && value !== after.fields[i])) return 'changed'
  return target.field !== undefined && before.fields[target.field] !== after.fields[target.field] ? 'input-only' : 'unchanged'
}
