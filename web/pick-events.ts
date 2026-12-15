import { describeTarget, pickElement, validTarget, type PickTarget } from './pick-target.ts';

export type PickActions = {
  choose: (target: PickTarget) => void;
  cancel: () => void;
  warn: (message: string) => void;
};

// 只在独立的初始页面副本上监听，绝不向组件的交互接口转发事件。
export function listenForPick(doc: Document, size: PickTarget['size'], actions: PickActions) {
  const controller = new AbortController();
  const options = {capture: true, signal: controller.signal};
  const style = doc.createElement('style');
  style.textContent = '*{cursor:crosshair!important;user-select:none!important;touch-action:pan-x pan-y pinch-zoom}' +
    '[data-aw-highlight]{outline:3px solid #008b68!important;outline-offset:-2px!important;' +
    'box-shadow:inset 0 0 0 9999px #13b98d24,0 0 0 2px white!important}';
  doc.head.append(style);
  doc.querySelectorAll('[data-aw-highlight]').forEach(node => node.removeAttribute('data-aw-highlight'));
  doc.querySelectorAll('h1,h2,h3,h4,h5,h6,article,section,li,img,a,label,[data-aw-click]').forEach(node => {
    node.setAttribute('tabindex', '0');
  });
  let marked: Element | undefined;
  function element(event: Event) {
    const node = event.target as Element | null;
    if (event.isTrusted && node?.nodeType === 1 && node.ownerDocument === doc) return pickElement(node);
  }
  function highlight(node?: Element) {
    if (node === marked) return;
    marked?.removeAttribute('data-aw-highlight');
    marked = node;
    marked?.setAttribute('data-aw-highlight', '');
  }
  function block(event: Event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function choose(event: Event) {
    block(event);
    const node = element(event);
    if (!node || controller.signal.aborted) return;
    const target = describeTarget(node, size);
    if (!validTarget(target) || doc.querySelectorAll(target.path).length !== 1 || doc.querySelector(target.path) !== node) {
      actions.warn('这个位置有多个相似元素，请选择外层卡片或直接描述修改要求。');
      return;
    }
    controller.abort();
    actions.choose(target);
  }
  doc.addEventListener('pointerover', e => highlight(element(e)), options);
  doc.addEventListener('pointerout', e => { if (!e.relatedTarget) highlight(); }, options);
  doc.addEventListener('focusin', e => highlight(element(e)), options);
  doc.addEventListener('focusout', () => highlight(), options);
  for (const type of ['mousedown', 'beforeinput', 'change', 'submit', 'dragstart', 'drop']) {
    doc.addEventListener(type, block, options);
  }
  // 禁用按钮不会触发 click，使用其真实指针抬起事件。触屏滚动会取消该事件。
  doc.addEventListener('pointerup', e => {
    if (e.button === 0 && e.isPrimary && element(e)?.matches(':disabled')) choose(e);
  }, options);
  doc.addEventListener('click', choose, options);
  doc.addEventListener('keydown', e => {
    if (!e.isTrusted || e.key === 'Tab') return;
    if (e.key === 'Escape') { block(e); actions.cancel(); }
    else if (e.key === 'Enter' || e.key === ' ') choose(e);
    else if (element(e)?.matches('input,select,textarea')) block(e);
  }, options);
  return () => {
    controller.abort();
    highlight();
    style.remove();
  };
}
