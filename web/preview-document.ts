import { previewPath, type PreviewSource } from '../shared/preview.ts';

export type TrialPlan = {script: string; jobsDemo: boolean; omittedFiles: string[]};
export type StaticPage = {srcDoc: string; limited: boolean; trial?: TrialPlan; projectTrial?: PreviewSource['projectTrial']};

// 仅提取普通内联脚本作为 QuickJS 的输入。外链、模块、事件属性一律不会交给浏览器执行。
function inlineTrial(root: DocumentFragment): TrialPlan | undefined {
  const scripts = Array.from(root.querySelectorAll('script'));
  if (!scripts.length || scripts.some(el => el.hasAttribute('src') ||
    !['', 'application/javascript', 'text/javascript'].includes(el.type.trim().toLowerCase()))) return;
  const script = scripts.map(el => el.textContent).join('\n;\n');
  if (!script.trim() || new TextEncoder().encode(script).length > 256 * 1024) return;
  const jobsDemo = script.includes('/api/jobs') && ['taskSearch','taskStatus','taskKind','taskList','taskCount']
    .every(id => root.getElementById(id));
  const omittedFiles = Array.from(root.querySelectorAll('input[type=file][id]'), el => el.id);
  return {script, jobsDemo, omittedFiles};
}
const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'";
const allowed = new Set(('address article aside footer header h1 h2 h3 h4 h5 h6 hgroup main nav search section div p hr pre blockquote ol ul menu li dl dt dd figure figcaption ' +
  'a abbr b bdi bdo br cite code data dfn em i kbd mark q rp rt ruby s samp small span strong sub sup time u var wbr ins del ' +
  'table caption colgroup col tbody thead tfoot tr td th form label input button select option optgroup textarea output progress meter fieldset legend details summary img picture').split(' '));
const omitted = new Set('script base meta template iframe object embed frame frameset noscript title audio video source track portal'.split(' '));
const empty = new Set(['br', 'hr', 'wbr', 'col', 'input', 'img']);
const attributes = new Set(('class id title lang dir hidden role aria-label aria-hidden aria-checked aria-selected aria-current aria-expanded aria-pressed aria-live ' +
  'width height colspan rowspan scope start reversed open type checked selected disabled readonly placeholder value min max step rows cols multiple size for').split(' '));
const shapes = new Set(['svg','g','path','rect','circle','line','polyline','polygon','ellipse']);
const shapeAttributes = new Set(('xmlns viewBox preserveAspectRatio fill stroke stroke-width stroke-linejoin stroke-linecap stroke-dasharray stroke-dashoffset ' +
  'fill-rule opacity fill-opacity stroke-opacity transform cx cy r rx ry x y x1 x2 y1 y2 d points').split(' '));

function escapeText(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function frameDocument(body: string) {
  return '<!doctype html><html lang="zh-CN"><head><meta http-equiv="Content-Security-Policy" content="' + policy +
    '"><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    '<style>html{overscroll-behavior:contain}*,*::before,*::after{animation:none!important;transition:none!important}</style>' +
    '</head><body>' + body + '</body></html>';
}

// 模板的内容不挂入宿主页。仅重建允许的元素、属性及本次响应自带的位图。
// 最终文档还要在无任何授权的 sandbox 中显示，不能直接嵌进工作台 DOM。
export function staticPage(source: PreviewSource, offerTrial = false): StaticPage {
  const doc = document.implementation.createHTMLDocument('');
  const template = doc.createElement('template');
  template.innerHTML = source.html;
  const chunks: string[] = [];
  let limited = false;
  let visible = false;
  let nodes = 0;
  let remaining = 5 * 1024 * 1024;
  const large = () => new Error('页面结构或资源过大，请提供精简的 preview.html。');
  const write = (value: string) => {
    remaining -= value.length;
    if (remaining < 0) throw large();
    chunks.push(value);
  };
  function image(from: string, url: string) {
    const path = previewPath(from, url);
    const data = path && Object.hasOwn(source.images, path) ? source.images[path] : '';
    if (!/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(data)) {
      limited = true;
      return '';
    }
    return data;
  }
  function css(text: string, from: string) {
    // CSP 是资源访问的最终边界，重写常规 url 是为了显示本地图片。
    let budget = remaining;
    const clean = text.replace(/@import\b[^;}]*(?:;|$)/gi, () => { limited = true; return ''; })
      .replace(/url\(\s*(?:"([^"]{0,1024})"|'([^']{0,1024})'|([^\s()'"]{1,1024}))\s*\)/gi, (_, double, single, bare) => {
        const data = image(from, (double ?? single ?? bare).trim());
        budget -= data.length;
        if (budget < 0) throw large();
        return data ? 'url("' + data + '")' : 'none';
      });
    return clean.replaceAll('<', '\\3c ');
  }
  function visit(node: Node, depth: number, svg = false) {
    if (++nodes > 12000 || depth > 96) throw large();
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      if (text.trim()) visible = true;
      write(escapeText(text));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.localName;
    const vector = el.namespaceURI === 'http://www.w3.org/2000/svg';
    if (vector) {
      if ((!svg && tag !== 'svg') || !shapes.has(tag)) { limited = true; return; }
    } else if (svg || el.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      limited = true;
      return;
    }
    if (omitted.has(tag)) {
      if (!['meta', 'title'].includes(tag)) limited = true;
      return;
    }
    if (tag === 'style' || tag === 'link') {
      if (tag === 'link' && !el.getAttribute('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')) return;
      const path = tag === 'style' ? source.entry : previewPath(source.entry, el.getAttribute('href') ?? '');
      if (!path || (tag === 'link' && !Object.hasOwn(source.styles, path))) { limited = true; return; }
      const media = el.getAttribute('media');
      write('<style' + (media ? ' media="' + escapeText(media) + '"' : '') + '>');
      write(css(tag === 'style' ? el.textContent ?? '' : source.styles[path], path));
      write('</style>');
      return;
    }
    const name = vector || allowed.has(tag) ? tag : 'div';
    if (name !== tag) limited = true;
    if (name === 'input' && /^(?:file|password|hidden|image)$/i.test(el.getAttribute('type') || '')) return;
    if (['input','button','textarea','img','svg','meter','progress'].includes(name)) visible = true;
    write('<' + name);
    for (const attr of el.attributes) {
      const key = attr.name;
      if (key === 'style') {
        write(' style="' + escapeText(css(attr.value, source.entry)) + '"');
      } else if (attributes.has(key) || (vector && shapeAttributes.has(key)) || /^data-[a-z][a-z0-9_-]*$/.test(key)) {
        write(' ' + key + '="' + escapeText(attr.value) + '"');
      }
    }
    if (name === 'img') {
      const src = image(source.entry, el.getAttribute('src') ?? '');
      if (src) write(' src="' + src + '"');
      write(' alt="' + escapeText(el.getAttribute('alt') ?? '') + '"');
    }
    write('>');
    if (empty.has(name)) return;
    for (const child of el.childNodes) visit(child, depth + 1, vector);
    write('</' + name + '>');
  }
  for (const child of template.content.childNodes) visit(child, 0);
  if (!visible) throw new Error('没有可显示的静态内容。依赖脚本渲染的页面需要额外提供静态 preview.html。');
  const trial = offerTrial ? inlineTrial(template.content) : undefined;
  const target = source.projectTrial;
  const projectTrial = trial?.jobsDemo && target?.snapshotHash === source.snapshotHash &&
    target?.candidateId === source.candidateId && target?.executionId === source.executionId ? target : undefined;
  return {srcDoc: frameDocument(chunks.join('')), limited, trial, projectTrial};
}
