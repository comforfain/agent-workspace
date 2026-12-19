import {useLayoutEffect, useRef, type ReactNode} from 'react';
import type {ChatSource} from './chat-task';
import {Glyph} from './workspace-art';

export type ChatTask = {source: ChatSource; close: () => void};

export function ChatTaskSheet({close, saving, children}: {
  close: () => void; saving: boolean; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  return <dialog ref={ref} className="chat-task-sheet" aria-label="核对修改需求"
    onKeyDown={event => {
      // 从聊天用快捷键打开时，长按回车不能触发关闭、保存版本或创建任务。
      if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.target instanceof HTMLTextAreaElement) return;
      if (event.ctrlKey || event.metaKey || event.repeat || event.target instanceof HTMLInputElement) event.preventDefault();
    }}
    onCancel={e => {e.preventDefault(); if (!saving) close();}}>
    <div className="chat-task-bar">
      <span><Glyph name="chat"/>从聊天创建任务</span>
      <button type="button" disabled={saving} onClick={close}>返回聊天<Glyph name="close"/></button>
    </div>
    <div className="task-content">{children}</div>
  </dialog>;
}
