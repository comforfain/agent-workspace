import {useEffect, useState} from 'react';
import type {TaskNotice} from './task-notices';
import {noticeLabel} from './notice-inbox';
import {Glyph} from './workspace-art';
import './notice-alert.css';

export function NoticeBell({unread, onClick}: {unread: number; onClick: () => void}) {
  const label = unread ? '任务通知，' + unread + ' 条未读' : '任务通知';
  return <button className="plain-icon notice-bell" type="button" onClick={onClick} aria-haspopup="dialog"
    title={label} aria-label={label}><Glyph name="bell"/>
    {unread > 0 && <span aria-hidden="true">{unread}</span>}
  </button>;
}

export function NoticeToast({item, disabled, onView, onDismiss}: {
  item: TaskNotice; disabled: boolean; onView: (item: TaskNotice) => void; onDismiss: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    if (hover || focus) return;
    let timer: number;
    function schedule() {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(onDismiss, 9000);
    }
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [item, onDismiss, hover, focus]);

  return <aside className="notice-toast" aria-label="新任务通知" data-result={item.result}
    onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
    onFocus={() => setFocus(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false); }}>
    <div className="notice-symbol"><Glyph name={item.result === 'complete' ? 'check' : 'bell'}/></div>
    <div role="status" aria-atomic="true"><strong>{noticeLabel(item)}</strong><span>{item.title}</span></div>
    <button type="button" className="notice-view" disabled={disabled} onClick={() => onView(item)}>
      {item.kind === 'queue' ? '查看队列' : item.result === 'complete' ? '查看结果' : '查看任务'}
    </button>
    <button type="button" className="plain-icon" aria-label="收起提醒" onClick={onDismiss}><Glyph name="close"/></button>
  </aside>;
}
