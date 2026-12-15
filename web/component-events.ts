import type { ComponentAction } from '../shared/preview';

export type Interact = (action: ComponentAction, revision: number) => void;

// 脚本始终禁用。只有父页面监听已净化文档的真实用户事件，跨窗口仅传递编号和表单值。
export function listenToComponent(doc: Document, revision: number, interact: Interact) {
  function clicked(event: MouseEvent) {
    if (!event.isTrusted) return;
    const target = event.target as HTMLElement;
    if (target.closest('input[data-aw-change], select[data-aw-change], textarea[data-aw-change]')) return;
    const node = target.closest<HTMLElement>('[data-aw-click]');
    if (!node || node.matches(':disabled')) return;
    event.preventDefault();
    interact({type: 'click', id: Number(node.dataset.awClick)}, revision);
  }
  function changed(event: Event) {
    if (!event.isTrusted) return;
    const node = event.target as HTMLInputElement;
    if (!node.matches('input[data-aw-change], select[data-aw-change], textarea[data-aw-change]') || node.disabled) return;
    const id = Number(node.dataset.awChange);
    const action = node.type === 'checkbox' || node.type === 'radio' ? {checked: node.checked} : {value: node.value};
    interact({type: 'change', id, ...action}, revision);
  }
  doc.addEventListener('click', clicked);
  doc.addEventListener('change', changed);
  return () => {
    doc.removeEventListener('click', clicked);
    doc.removeEventListener('change', changed);
  };
}
