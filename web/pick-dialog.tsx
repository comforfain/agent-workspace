import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import type { PreviewSource } from '../shared/preview';
import { useComponentPreviews, type ComponentView } from './component-preview';
import type { PickActions } from './pick-events';
import type { PickTarget } from './pick-target';
import { PreviewFrame, PreviewIcon } from './preview-frame';
import { Glyph } from './workspace-art';
import './pick-dialog.css';

type FrameProps = {name: string; picker: PickActions};

export function PickPage({frame, ...props}: FrameProps & {frame?: ComponentView}) {
  if (frame?.initialPage) return <PreviewFrame slot={props.name} picker={props.picker} page={frame.initialPage}/>;
  if (frame?.error) return <p className="warning" role="alert">{frame.error} 请关闭点选后重新读取网页。</p>;
  return <p className="quiet" role="status">正在准备初始页面…</p>;
}

// 已采纳的优化版可能不在当前对比中。用冻结的对比副本只渲染目标一侧，退出时释放两侧。
export function PickIteration({items, id, ...props}: FrameProps & {items: PreviewSource[]; id: string}) {
  const {frames, perform} = useComponentPreviews(items, false);
  const after = items[1];
  const ready = after?.executionId === id && after.candidateId === id && !!after.componentId;
  useEffect(() => {
    if (ready) void perform(after, 0, null);
  }, [after, ready, perform]);
  if (!ready) return <p role="alert">版本已变化，请关闭点选后重新读取网页。</p>;
  return <PickPage {...props} frame={frames[after.componentId!]}/>;
}

export function PickDialog({name, choose, cancel, children}: {
  name: string; choose: (target: PickTarget) => void; cancel: () => void;
  children: (props: FrameProps) => ReactNode;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const [warning, warn] = useState('');
  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={modal} className="preview-dialog pick-dialog" aria-label={'点选修改 · ' + name}
    onCancel={cancel}>
    <div className="pick-heading">
      <div className="preview-tools">
        <strong><Glyph name="pick"/>点选修改</strong>
        <button type="button" className="preview-action" aria-label="取消点选" title="取消点选" onClick={cancel}>
          <PreviewIcon name="close"/>
        </button>
      </div>
      <p><b>{name}</b> · 点击要改的地方，回到输入框说明要求。</p>
      {warning && <p className="warning" role="alert">{warning}</p>}
    </div>
    <Fragment key={name}>{children({name, picker: {choose, cancel, warn}})}</Fragment>
    <p className="pick-hint">这里显示初始页面，点选不会触发网页操作。</p>
  </dialog>;
}
