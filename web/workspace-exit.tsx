import {useEffect, useRef, useState} from 'react';
import {api} from './api';
import {BrandMark, Glyph} from './workspace-art';
import './workspace-exit.css';

export function ExitButton({available, disabled, open}: {available?:boolean; disabled:boolean; open:() => void}) {
  if (available !== true) return null;
  return <button type="button" className="bar-button workspace-exit" onClick={open} disabled={disabled}
    aria-label="退出工作台" aria-haspopup="dialog" title="退出工作台">
    <Glyph name="power"/><span>退出工作台</span>
  </button>;
}

export async function requestWorkspaceExit(request = api<{ok:boolean}>) {
  const result = await request('/workspace/exit', {confirm:true}, AbortSignal.timeout(10000));
  if (result?.ok !== true) throw Error('暂时无法确认工作台是否已退出。');
}

export function ExitDialog({close, exited}: {close:() => void; exited:() => void}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  async function confirm() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await requestWorkspaceExit();
      if (ref.current) exited();
    } catch (reason) {
      if (!ref.current) return;
      setError(reason instanceof Error && !(reason instanceof TypeError) && reason.name !== 'TimeoutError'
        ? reason.message : '暂时联系不上工作台，无法确认是否已退出。');
      pending.current = false;
      setBusy(false);
    }
  }
  return <dialog ref={ref} className="exit-dialog" aria-labelledby="exit-title" aria-describedby="exit-detail"
    onCancel={event => {event.preventDefault(); if (!pending.current) close();}}>
    <div className="dialog-heading"><h2 id="exit-title">退出工作台？</h2></div>
    <div id="exit-detail">
      <p>本机的工作台服务会关闭，其他打开工作台的标签页也会断开。已保存的项目、会话和任务都会保留。</p>
      <p>还没写完的文字，请先复制保存。</p>
    </div>
    {error && <p className="dialog-error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
      <button type="button" className="primary" disabled={busy} onClick={confirm}>{busy ? '正在退出…' : '确认退出'}</button>
    </div>
  </dialog>;
}

// 只保留在当前标签页的内存里，不把草稿发给服务，也不写入浏览器存储。
export function collectExitText(drafts:Record<string,string>, fields:Iterable<{value:string}>) {
  return [...new Set([...Array.from(fields, field => field.value), ...Object.values(drafts)].filter(text => text.trim()))];
}

export function ExitedWorkspace({texts}: {texts:string[]}) {
  return <main className="exited-workspace">
    <BrandMark/>
    <h1 role="status">工作台已退出</h1>
    <p>已保存的项目、会话和任务都会保留。重新启动工作台后，刷新此页面即可继续。</p>
    {texts.length > 0 && <details>
      <summary>查看输入框里的文字（{texts.length}）</summary>
      <p>文字暂时留在这个标签页。需要的内容请在关闭或刷新前复制保存。</p>
      {texts.map((text,index) => <textarea key={index} value={text} readOnly rows={3} aria-label={'输入内容 ' + (index + 1)}/>)}
    </details>}
  </main>;
}
