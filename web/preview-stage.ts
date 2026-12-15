import { useLayoutEffect, useRef, useState } from 'react';

// 留足操作空间才默认并排。用户主动选定的视图在切换设备或调整窗口时优先。
export function previewSelection(slots: string[], width: number, explicit: string | undefined,
  preferences: (string | undefined | null)[]) {
  if (explicit === '' || (explicit && slots.includes(explicit))) return explicit;
  if (width >= (slots.length === 3 ? 820 : 560)) return '';
  return preferences.find(slot => slot && slots.includes(slot)) ?? slots[0] ?? '';
}

export function previewName(slot: string) {
  if (slot === 'C') return '融合 C';
  return previewLabel(slot);
}

export function previewLabel(slot: string) {
  return /^[ABC]$/.test(slot) ? '方案 ' + slot : slot;
}

function activeVersion(dialog: HTMLDialogElement) {
  return dialog.querySelector<HTMLButtonElement>('.preview-tabs [aria-pressed="true"]');
}

// 同一个非模态预览升到浏览器顶层，避免搬动、克隆 iframe 导致输入和滚动位置丢失。
export function usePreviewStage() {
  const dialog = useRef<HTMLDialogElement>(null);
  const holder = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [focused, setFocused] = useState(false);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = dialog.current!;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
  }, []);

  function enter() {
    const el = dialog.current, section = holder.current;
    if (!el || !section) return;
    if (focused) {
      // 专注模式内再次放大时，原缩略图按钮会随布局切换消失。
      requestAnimationFrame(() => {
        if (el.matches(':modal')) activeVersion(el)?.focus({preventScroll: true});
      });
      return;
    }
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    section.style.height = section.getBoundingClientRect().height + 'px';
    el.close();
    el.showModal();
    setFocused(true);
    el.scrollTop = 0;
    requestAnimationFrame(() => closeButton.current?.focus({preventScroll: true}));
  }
  function exit() {
    const el = dialog.current, section = holder.current;
    if (!el || !section || !focused) return;
    el.close();
    el.show();
    section.style.height = '';
    setFocused(false);
    requestAnimationFrame(() => {
      if (dialog.current !== el || el.matches(':modal')) return;
      // 切换版本后，原放大按钮可能已卸载或位于隐藏的卡片中。
      const previous = opener.current;
      const target = previous?.isConnected && previous.getClientRects().length && getComputedStyle(previous).visibility === 'visible'
        ? previous : activeVersion(el) ?? section;
      target.focus({preventScroll: true});
    });
  }
  return {dialog, holder, closeButton, focused, width, enter, exit};
}
