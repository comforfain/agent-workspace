import {useId, useLayoutEffect, useRef, useState} from 'react';
import {Glyph} from './workspace-art';
import './export-control.css';

type ExportProps = {
  path: string; competitionId: string; version: string; revision: number;
  baseId: string; name: string; title: string; disabled: boolean;
};
const formats = {
  html: {type: 'text/html', label: '独立网页 HTML', hint: '下载后直接用浏览器打开'},
  zip: {type: 'application/zip', label: '网页和源码 ZIP', hint: '解压后打开 index.html'},
};
type Format = keyof typeof formats;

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
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const reason = [payload?.message, payload?.error?.message, payload?.error].find(value => typeof value === 'string');
    throw new Error(reason || '导出失败，本地服务返回 ' + response.status + '。请重试。');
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

export function ExportControl(props: ExportProps) {
  const {path, competitionId, version, revision, baseId, disabled} = props;
  // 快照或锁定状态发生变化时，同步销毁旧请求及其提示。
  return <ExportOptions key={JSON.stringify([path, competitionId, version, revision, baseId, disabled])} {...props}/>;
}

function ExportOptions(props: ExportProps) {
  const group = useId();
  const active = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Format>();
  const [notice, setNotice] = useState<{text: string; error?: boolean}>();
  useLayoutEffect(() => () => active.current?.abort(), []);

  async function download(format: Format) {
    if (props.disabled || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(format);
    setNotice(undefined);
    try {
      await downloadExport(props, format, controller.signal);
      if (!controller.signal.aborted) setNotice({text: '已请求下载 ' + format.toUpperCase() + '，请查看浏览器下载记录。'});
    } catch (reason) {
      if (!controller.signal.aborted) setNotice({error: true, text: reason instanceof Error && !(reason instanceof TypeError)
        ? reason.message : '无法下载，请检查本地服务后重试。'});
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setPending(undefined);
    }
  }

  const locked = props.disabled || !!pending;
  return <div className="export-control">
    <div className="export-heading">
      <button type="button" className="secondary" aria-expanded={open} aria-controls={group}
        disabled={locked} onClick={() => setOpen(!open)}>导出成品<Glyph name="down"/></button>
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
      <p id={group + '-note'}>网页可离线使用。支持保存的页面会在原浏览器记录进度，换设备前请先备份。两种文件都含源码，分享前请检查敏感信息。</p>
      {pending && <p role="status">正在准备 {pending.toUpperCase()}…</p>}
      {notice && <p className={notice.error ? 'warning' : undefined} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
    </div>
  </div>;
}
