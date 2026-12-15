import type {TrialAction, TrialNode, TrialPatch, TrialSeed} from '../shared/trial-engine';
import type {ProjectTrialJob} from '../shared/project-trial';
import type {TrialPlan} from './preview-document';

const tags = new Set(['div', 'span', 'p', 'strong', 'li', 'small', 'b', 'em', 'ul', 'ol']);
const jobControls = new Set(['taskSearch', 'taskStatus', 'taskKind']);
const isText = (value: unknown) => typeof value === 'string' && value.length <= 32768;
const control = (el: Element): el is HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement =>
  ['input', 'button', 'select', 'textarea'].includes(el.localName);

// 即使候选脚本在虚拟机内篡改返回值，也只能更新已有元素或添加白名单内的纯展示节点。
export function checkPatches(data: unknown, ids: ReadonlySet<string>): data is TrialPatch[] {
  let remaining = 256;
  function validNode(node: TrialNode, depth: number): boolean {
    return !!node && depth <= 8 && --remaining >= 0 && tags.has(node.tag) && isText(node.text)
      && isText(node.className) && (node.state === undefined || isText(node.state))
      && Array.isArray(node.children) && node.children.every(child => validNode(child, depth + 1));
  }
  return Array.isArray(data) && data.length <= ids.size && data.every((patch: TrialPatch) =>
    !!patch && ids.has(patch.id) && [patch.text, patch.className, patch.value].every(v => v === undefined || isText(v))
    && [patch.hidden, patch.checked, patch.disabled].every(v => v === undefined || typeof v === 'boolean')
    && (patch.children === undefined || (Array.isArray(patch.children) && patch.children.every(node => validNode(node, 1)))));
}

function displayNode(doc: Document, node: TrialNode) {
  const el = doc.createElement(node.tag);
  el.className = node.className;
  el.textContent = node.text;
  if (node.state) el.dataset.state = node.state;
  for (const child of node.children) el.append(displayNode(doc, child));
  return el;
}

function applyPatch(doc: Document, el: HTMLElement, patch: TrialPatch) {
  if (patch.hidden !== undefined) el.hidden = patch.hidden;
  if (patch.className !== undefined) el.className = patch.className;
  if (patch.children) el.replaceChildren(...patch.children.map(child => displayNode(doc, child)));
  else if (patch.text !== undefined) el.textContent = patch.text;
  if (control(el)) {
    if (patch.disabled !== undefined) el.disabled = patch.disabled;
    if (patch.value !== undefined && el.value !== patch.value) el.value = patch.value;
    if (patch.checked !== undefined && el.localName === 'input') (el as HTMLInputElement).checked = patch.checked;
  }
}

// 在试用副本中聚焦任务区，避免结果数减少时浏览器向上滚回上传表单。
function focusJobs(doc: Document, elements: Map<string, HTMLElement>) {
  const search = elements.get('taskSearch');
  const section = search?.closest('section');
  if (!section || !['taskStatus','taskKind','taskList','taskCount'].every(id => section.contains(elements.get(id) ?? null))) return;
  for (let current: Element = section; current.parentElement && current !== doc.body; current = current.parentElement) {
    for (const child of current.parentElement.children) {
      if (child !== current && child.localName !== 'style') (child as HTMLElement).style.setProperty('display','none','important');
    }
  }
}

export function runTrial(doc: Document, plan: TrialPlan, report: (status: 'ready' | 'error' | 'timeout') => void,
  jobs?: ProjectTrialJob[]) {
  const elements = new Map<string, HTMLElement>();
  const seeds: TrialSeed[] = [];
  // 只读取清洗后的文档。上传控件已由静态渲染器移除，脚本只会看到空占位符。
  for (const el of doc.querySelectorAll<HTMLElement>('[id]')) {
    if (!el.id || elements.has(el.id) || el.namespaceURI !== 'http://www.w3.org/1999/xhtml'
      || ['style','script','link','meta','base'].includes(el.localName)) continue;
    elements.set(el.id, el);
    seeds.push({id: el.id, tag: el.localName, value: control(el) ? el.value : '',
      checked: el.localName === 'input' && (el as HTMLInputElement).checked, hidden: el.hidden,
      disabled: control(el) && el.disabled, text: el.textContent ?? '', className: el.className});
  }
  for (const id of plan.omittedFiles) if (!elements.has(id)) {
    seeds.push({id, tag: 'input', value: '', checked: false, hidden: true, disabled: true, text: '', className: ''});
  }
  const ids = new Set(elements.keys());
  if (plan.jobsDemo) focusJobs(doc, elements);
  const allowed = (el: Element) => elements.get(el.id) === el && (!plan.jobsDemo || jobControls.has(el.id));
  for (const el of doc.querySelectorAll('button, input, select, textarea')) {
    if (control(el) && !allowed(el)) el.disabled = true;
  }
  const worker = new Worker(new URL('./trial-worker.ts', import.meta.url), {type: 'module'});
  const abort = new AbortController();
  let timer: number;
  let pending = true;
  let first = true;
  const actions: TrialAction[] = [];
  function stop() {
    abort.abort();
    window.clearTimeout(timer);
    worker.terminate();
  }
  function fail(reason: 'timeout' | 'error' = 'error') {
    if (abort.signal.aborted) return;
    stop();
    report(reason);
  }
  function dispatch() {
    if (pending || !actions.length) return;
    pending = true;
    timer = window.setTimeout(() => fail('timeout'), 1500);
    worker.postMessage(actions.shift());
  }
  function receive(event: Event) {
    const el = event.target as HTMLElement | null;
    if (!el || !control(el) || el.disabled || !allowed(el)) return;
    if (event.type === 'click' && el.localName !== 'button' && !el.matches('input[type="button"],input[type="checkbox"],input[type="radio"]')) return;
    if (el.value.length > 4096) return fail();
    const action = {type: event.type as TrialAction['type'], id: el.id, value: el.value,
      checked: el.localName === 'input' && (el as HTMLInputElement).checked};
    const last = actions.at(-1);
    if (action.type === 'input' && last?.id === action.id && last.type === action.type) actions.pop();
    if (actions.length >= 32) return fail();
    actions.push(action);
    dispatch();
  }
  doc.addEventListener('submit', event => event.preventDefault(), {signal: abort.signal});
  worker.onerror = worker.onmessageerror = () => fail();
  worker.onmessage = ({data}) => {
    if (abort.signal.aborted) return;
    window.clearTimeout(timer);
    try {
      if (!checkPatches(data?.patches, ids)) return fail();
      for (const patch of data.patches) {
        const el = elements.get(patch.id)!;
        if (plan.jobsDemo && !['taskList','taskCount','taskHint'].includes(patch.id)) continue;
        if (!actions.some(action => action.id === patch.id)) applyPatch(doc, el, patch);
      }
      if (first) {
        first = false;
        for (const type of ['input', 'change', 'click']) doc.addEventListener(type, receive, {signal: abort.signal});
        report('ready');
        if (plan.jobsDemo) requestAnimationFrame(() => {
          if (abort.signal.aborted) return;
          const search = elements.get('taskSearch');
          search?.scrollIntoView({block: 'nearest'});
          search?.focus({preventScroll: true});
        });
      }
      pending = false;
      dispatch();
    } catch { fail(); }
  };
  timer = window.setTimeout(() => fail('timeout'), 6000);
  // 仅传任务记录。任务地址、会话标识和启动/停止操作都留在工作台。
  worker.postMessage({script: plan.script, seeds, jobSource: plan.jobsDemo && (jobs ?? true)});
  return stop;
}
