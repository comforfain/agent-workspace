export type PickTarget = {kind: string; path: string; label: string; size: 'phone' | 'desktop'};

// 生成与恢复共用相同的标签白名单。页面提供的属性和文字都不进入结构路径。
const kinds = new Map<string, string>();
for (const [kind, tags] of Object.entries({
  按钮: 'button', 链接: 'a', 标签: 'label', 输入框: 'input textarea', 下拉框: 'select',
  标题: 'h1 h2 h3 h4 h5 h6', 图片: 'img picture', 图标: 'svg', 卡片: 'article div',
  导航: 'nav', 页眉: 'header', 页脚: 'footer', 侧栏: 'aside', 表单: 'form fieldset search',
  列表: 'ol ul menu dl', 列表项: 'li dt dd', 表格: 'table thead tbody tfoot', 表格行: 'tr',
  单元格: 'th td', 分隔线: 'hr', 进度条: 'progress meter', 输出: 'output',
  区域: 'main section hgroup address figure details', 摘要: 'summary',
  文字: 'p pre blockquote figcaption caption legend abbr b bdi bdo cite code data dfn em i kbd mark q rp rt ruby s samp small span strong sub sup time u var ins del',
})) {
  for (const tag of tags.split(' ')) kinds.set(tag, kind);
}
const maxDepth = 8, maxPath = 160, maxLabel = 24;
const fields = ['input', 'textarea', 'select', 'option', 'optgroup', 'output', 'meter', 'progress'];
const actions = 'button,a,label,summary,input,textarea,select,output,meter,progress';
const invisible = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu;

export function pickElement(node: Element): Element | undefined {
  // 事件来自另一个窗口，不能用宿主页的 Element 做 instanceof 判断。
  if (node.nodeType !== 1 || node.matches('html,head,body,style,script,template')) return;
  const element = node.closest(actions) ?? node.closest('h1,h2,h3,h4,h5,h6') ?? node.closest('svg') ?? node;
  if (kinds.has(element.localName)) return element;
}

function segment(element: Element) {
  const tag = element.localName;
  let index = 0, count = 0;
  for (const child of element.parentElement?.children ?? []) {
    if (child.localName !== tag) continue;
    count++;
    if (child === element) index = count;
    if (index && count > 1) break;
  }
  return count > 1 ? tag + ':nth-of-type(' + index + ')' : tag;
}

function structuralPath(element: Element) {
  let path = '';
  for (let node: Element | null = element, depth = 0; node && depth < maxDepth; node = node.parentElement, depth++) {
    if (!kinds.has(node.localName)) break;
    const next = segment(node) + (path ? ' > ' + path : '');
    if (next.length > maxPath) break;
    path = next;
  }
  return path;
}

function localLabel(element: Element) {
  if (element.closest(fields.join(','))) return '';
  let text = '';
  // 只看自身和行内文字，不读取控件值，也不把整张卡片的正文拼进标签。
  function visit(node: Element) {
    if (node.matches('[hidden],[aria-hidden="true"]') ||
      !node.checkVisibility?.({opacityProperty: true, visibilityProperty: true})) return;
    for (const child of node.childNodes) {
      if (text.length > maxLabel * 2) break;
      if (child.nodeType === 3) {
        text += (child.nodeValue ?? '').slice(0, 256).replace(/\s+/g, ' ').replace(invisible, '');
      } else if (child.nodeType === 1) {
        const inline = child as Element;
        if (kinds.get(inline.localName) === '文字' && !inline.matches('p,pre,blockquote,figcaption,caption,legend')) visit(inline);
      }
    }
  }
  visit(element);
  const chars = [...text.trim().replace(/ +/g, ' ')];
  return chars.length > maxLabel ? chars.slice(0, maxLabel - 1).join('') + '…' : chars.join('');
}

export function describeTarget(element: Element, size: PickTarget['size']): PickTarget {
  const kind = kinds.get(element.localName);
  if (!kind) throw new Error('请选择页面中的可见元素。');
  return {kind, path: structuralPath(element), label: localLabel(element), size};
}

export function validTarget(value: unknown): value is PickTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 4 || !['kind', 'path', 'label', 'size'].every(key => keys.includes(key))) return false;
  const {kind, path, size, label} = value as Partial<PickTarget>;
  if (typeof kind !== 'string' || typeof path !== 'string' || path.length > maxPath ||
    (size !== 'phone' && size !== 'desktop') || typeof label !== 'string' || label.length > maxLabel * 2 ||
    [...label].length > maxLabel || label.match(invisible) || label.trim().replace(/\s+/g, ' ') !== label) return false;
  const parts = path.split(' > ');
  if (parts.length > maxDepth) return false;
  let tag = '';
  for (const part of parts) {
    const match = /^([a-z][a-z0-9]*)(?::nth-of-type\(([1-9]\d{0,4})\))?$/.exec(part);
    if (!match || !kinds.has(match[1]) || Number(match[2]) > 12000) return false;
    if (['input', 'textarea', 'img', 'hr'].includes(tag) || (label && fields.includes(match[1]))) return false;
    tag = match[1];
  }
  return kinds.get(tag) === kind;
}
