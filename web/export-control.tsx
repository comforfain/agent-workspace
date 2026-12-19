import {useId, useLayoutEffect, useRef, useState} from 'react';
import {Glyph} from './workspace-art';
import './export-control.css';

type ExportProps = {
  path: string; competitionId: string; version: string; revision: number;
  baseId: string; name: string; title: string; disabled: boolean;
  onRecheck?: () => Promise<boolean> | undefined;
};
const formats = {
  html: {type: 'text/html', label: '独立网页 HTML', hint: '下载后直接用浏览器打开'},
  zip: {type: 'application/zip', label: '网页和源码 ZIP', hint: '解压后打开 index.html'},
};
type Format = keyof typeof formats;
type Notice = {text: string; error?: boolean; conflict?: boolean};

function filenamePart(value: string, fallback: string) {
  // 去掉路径、扩展名分隔符及方向控制符，给版本名和真实扩展名留足长度。
  const clean = value.normalize('NFC').replace(/[^\p{L}\p{N}\p{M}_-]+/gu, ' ').trim();
  return Array.from(clean).slice(0, 28).join('').trim() || fallback;
}

export async function downloadExport(props: ExportProps, format: Format, signal: AbortSignal) {
  const {path, competitionId, version, revision, baseId, title, name, disabled} = props;
  if (disabled || signal.aborted) return;
  const response = await fetch('/api' + path + '/export', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, signal, redirect: 'error',
    body: JSON.stringify({competitionId, expectedVersion: version, revision, baseId, format}),
  });
  if (signal.aborted) return;
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const reason = [payload?.message, payload?.error?.message, payload?.error].find(value => typeof value === 'string');
    throw Object.assign(new Error(reason || '导出失败，本地服务返回 ' + response.status + '。请重试。'), {status: response.status});
  }
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (type !== formats[format].type) throw new Error('文件格式不符，请刷新后重试。');
  const file = await response.blob();
  if (signal.aborted) return;
  if (!file.size) throw new Error('导出文件为空，请重试。');

  const link = document.createElement('a');
  if (!('download' in link)) throw new Error('当前浏览器不支持下载，请换用其他浏览器。');
  link.download = filenamePart(title, '网页') + '-' + filenamePart(name, '已采纳版') + '.' + format;
  // 始终当作二进制附件下载，避免把导出页面作为本站的 HTML 打开。
  const url = URL.createObjectURL(file.slice(0, file.size, 'application/octet-stream'));
  try {
    link.href = url;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// 只取消本次下载等待。即使浏览器迟迟不结束读取，过期响应也不能再触发下载。
export async function prepareExport(props: ExportProps, format: Format, controller: AbortController): Promise<Notice> {
  const {signal} = controller;
  const cancelled = {text: '已取消下载。需要时可重新选择格式。'};
  if (props.disabled || signal.aborted) return cancelled;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 30_000);
  try {
    const stopped = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
    await Promise.race([downloadExport(props, format, signal), stopped]);
    if (!signal.aborted) return {text: '已请求下载' + props.name + ' 的 ' + format.toUpperCase() + ' 文件，请查看浏览器下载记录。'};
  } catch (reason) {
    if (!signal.aborted) return {
      error: true, conflict: reason instanceof Error && 'status' in reason && reason.status === 409,
      text: reason instanceof Error && !(reason instanceof TypeError) ? reason.message : '无法下载，请检查本地服务后重试。',
    };
  } finally {
    clearTimeout(timer);
  }
  return timedOut ? {error: true, text: '准备文件超时。请检查本机工作台连接，再重新选择格式下载。'} : cancelled;
}

export function ExportProgress({pending, notice, cancel, recheck}: {
  pending?: Format; notice?: Notice; cancel: () => void; recheck?: () => void;
}) {
  if (pending) return <div className="export-progress">
    <span role="status">正在准备 {pending.toUpperCase()}…</span>
    <button type="button" className="secondary" onClick={cancel}>取消下载</button>
  </div>;
  if (!notice) return null;
  return <div className="export-progress">
    <span className={notice.error ? 'warning' : undefined} role={notice.error ? 'alert' : 'status'}>{notice.text}</span>
    {notice.conflict && recheck && <button type="button" className="secondary" onClick={recheck}>重新核对版本</button>}
  </div>;
}

export function ExportControl(props: ExportProps) {
  const {path, competitionId, version, revision, baseId} = props;
  // 换版时销毁旧请求及提示。同一版本临时锁定时仍需告诉用户下载已取消。
  return <ExportOptions key={JSON.stringify([path, competitionId, version, revision, baseId])} {...props}/>;
}

function ExportOptions(props: ExportProps) {
  const group = useId();
  const active = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Format>();
  const [notice, setNotice] = useState<Notice>();
  const [checking, setChecking] = useState(false);
  useLayoutEffect(() => () => {
    const controller = active.current;
    active.current = null;
    controller?.abort();
  }, []);
  useLayoutEffect(() => {
    if (!props.disabled) return;
    const controller = active.current;
    active.current = null;
    controller?.abort();
    setPending(undefined);
    setNotice(controller ? {text: '任务状态有变化，已取消下载。请核对版本后重新选择格式。'} : undefined);
  }, [props.disabled]);

  async function download(format: Format) {
    if (props.disabled || checking || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(format);
    setNotice(undefined);
    const result = await prepareExport(props, format, controller);
    if (active.current !== controller) return;
    active.current = null;
    setPending(undefined);
    setNotice(result);
  }

  async function recheck() {
    if (!props.onRecheck || checking || active.current) return;
    setChecking(true);
    try {
      if (await props.onRecheck()) setNotice({text: '已核对采纳版本。需要下载时请重新选择格式。'});
    } finally { setChecking(false); }
  }

  const locked = props.disabled || !!pending || checking;
  return <div className="export-control">
    <div className="export-heading">
      <button type="button" className="secondary" aria-expanded={open} aria-controls={group}
        disabled={locked} onClick={() => setOpen(!open)}>导出成品 <small>HTML / ZIP</small><Glyph name="down"/></button>
      <span>只导出已采纳的{props.name}，不改项目，不调用模型。</span>
    </div>
    <div id={group} hidden={!open}>
      <div className="export-formats">
        {(['html', 'zip'] as const).map(format =>
          <button type="button" key={format} className="secondary" disabled={locked} aria-describedby={group + '-note'}
            onClick={() => void download(format)}>
            <Glyph name={format === 'html' ? 'doc' : 'layers'}/>
            <span>{formats[format].label}<small>{formats[format].hint}</small></span>
          </button>)}
      </div>
      <p id={group + '-note'}>下载的是采纳时的网页，不含试用时填写的内容。网页可离线使用。支持保存的页面会在原浏览器记录进度，换设备前请先备份。两种文件都含源码，分享前请检查敏感信息。</p>
      {checking ? <p role="status">正在核对采纳版本…</p> :
        <ExportProgress pending={pending} notice={notice} cancel={() => active.current?.abort()} recheck={props.onRecheck && recheck}/>}
    </div>
  </div>;
}
