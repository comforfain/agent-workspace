import {useEffect, useId, useRef, useState} from 'react';
import type {TaskNotice} from './task-notices';
import type {Project} from './api';
import {desktopMode, setDesktopEnabled, type DesktopMode} from './desktop-notices';
import {Glyph} from './workspace-art';
import './notice-inbox.css';

const dateFormat = new Intl.DateTimeFormat('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});

export function noticeLabel(item: TaskNotice) {
  if (item.kind === 'queue') return item.runId === 'paused' ? '队列已暂停' :
    item.result === 'complete' ? '队列全部完成' : '队列已结束，请查看结果';
  if (item.kind === 'collaboration') {
    const name = item.mode === 'solo' ? '单人修改' : '双人协作';
    return name + (item.result === 'complete' ? '已完成' : item.result === 'cancelled' ? '已停止' : '需要查看');
  }
  if (item.result === 'attention') return '需要查看';
  if (item.result === 'cancelled') return '已停止';
  // 手动执行只报告本轮结束，不能据此推断页面检查、验收或采纳结果。
  if (item.kind === 'pair') return 'A/B 执行已结束';
  if (item.kind === 'fusion') return '融合 C 执行已结束';
  return '自动协作已完成';
}

function DesktopSetting() {
  const description = useId();
  const [mode, setMode] = useState<DesktopMode>(desktopMode);
  const [pending, setPending] = useState(false);
  const [declined, setDeclined] = useState(false);
  const enabled = mode === 'on';
  useEffect(() => {
    const refresh = () => setMode(desktopMode());
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);

  async function toggle() {
    setPending(true);
    const next = await setDesktopEnabled(!enabled);
    setMode(next);
    setDeclined(!enabled && next === 'off');
    setPending(false);
  }
  const help = mode === 'unsupported' ? '当前浏览器无法使用桌面通知。保留工作台标签页，仍可在这里查看提醒。'
    : mode === 'blocked' ? '浏览器已阻止桌面通知。保留工作台标签页，仍可在这里查看提醒。'
    : pending ? '正在更新桌面通知设置…'
    : declined && !enabled ? '桌面通知未开启。保留工作台标签页，仍可在这里查看提醒。'
    : '请保留工作台标签页。开启后，工作台在后台时会发送桌面提醒，隐藏项目名和任务内容。';
  return <div className="inbox-setting">
    <div><strong>桌面通知</strong><p id={description} role="status">{help}</p></div>
    <button type="button" role="switch" aria-label="桌面通知" aria-checked={enabled}
      aria-describedby={description} disabled={pending || mode === 'blocked' || mode === 'unsupported'}
      onClick={toggle}/>
  </div>;
}

type InboxProps = {
  items: TaskNotice[]; projects: Project[]; busy: boolean;
  onView: (item: TaskNotice) => void; onReadAll: () => void; onClose: () => void;
};

export function NoticeInbox({items, projects, busy, onView, onReadAll, onClose}: InboxProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const names = new Map(projects.map(project => [project.id, project.name]));
  const unread = items.filter(item => !item.read).length;
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  function dismiss() {
    dialog.current?.close();
    onClose();
  }
  return <dialog ref={dialog} className="notice-inbox" aria-label="任务通知"
    onCancel={event => { event.preventDefault(); dismiss(); }}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <div className="inbox-heading">
      <h2>任务通知</h2>
      {unread > 0 && <>
        <span aria-label={unread + ' 条未读'}>{unread}</span>
        <button type="button" className="inbox-read" onClick={onReadAll}>全部标为已读</button>
      </>}
      <button type="button" className="plain-icon" aria-label="关闭任务通知" onClick={dismiss}><Glyph name="close"/></button>
    </div>
    {items.length ? <ul className="inbox-items">{items.map(item => {
      const project = item.kind === 'queue' ? '任务队列' : names.get(item.projectId);
      const time = new Date(item.at);
      const title = item.title.trim() || '未命名任务';
      return <li key={JSON.stringify([item.projectId, item.taskId])}>
        <button type="button" disabled={busy || project === undefined} data-unread={!item.read || undefined}
          onClick={() => { dismiss(); onView(item); }}>
          <span className="inbox-content">
            <span className="inbox-line">
              {!item.read && <span className="inbox-dot" role="img" aria-label="未读"/>}
              <span className="inbox-result" data-result={item.result}>{noticeLabel(item)}</span>
              {Number.isFinite(time.getTime()) && <time dateTime={time.toISOString()}>{dateFormat.format(time)}</time>}
            </span>
            <strong title={title}>{title}</strong>
            <span className="inbox-project"><Glyph name="folder"/><span>{project ?? '项目不可用'}</span></span>
          </span>
          {project !== undefined && <span className="inbox-view">查看<Glyph name="arrow"/></span>}
        </button>
      </li>;
    })}</ul> : <div className="inbox-empty">
      <span><Glyph name="layers"/></span>
      <strong>还没有任务通知</strong>
      <p>任务结束或需要你查看时，提醒会出现在这里。</p>
    </div>}
    <DesktopSetting/>
  </dialog>;
}
