export type DesktopMode = 'unsupported' | 'blocked' | 'off' | 'on';

const key = 'agent-workspace.desktop-notices';
let revision = 0;
let failedToDisable = false;

export function desktopMode(): DesktopMode {
  try {
    if (typeof window === 'undefined' || typeof window.Notification !== 'function' ||
        typeof window.Notification.requestPermission !== 'function') return 'unsupported';
    const permission = window.Notification.permission;
    if (permission === 'denied') return 'blocked';
    if (failedToDisable) return 'unsupported';
    const enabled = window.localStorage.getItem(key) === 'on';
    return enabled && permission === 'granted' ? 'on' : 'off';
  } catch { return 'unsupported'; }
}

// 浏览器曾经授权不代表用户为当前工作台开启了提醒。只在用户主动操作时请求权限。
export async function setDesktopEnabled(enabled: boolean): Promise<DesktopMode> {
  if (typeof window === 'undefined') return 'unsupported';
  const current = ++revision;
  try {
    if (!enabled) {
      // 存储临时不可写时也应在本页立即停用。
      failedToDisable = true;
      window.localStorage.removeItem(key);
      failedToDisable = false;
    } else {
      const mode = desktopMode();
      if (mode !== 'off') return mode;
      const permission = window.Notification.permission === 'granted'
        ? 'granted' : await window.Notification.requestPermission();
      // 等待权限弹窗时，用户可能已经改了主意。
      if (current !== revision) return desktopMode();
      if (permission !== 'granted') return permission === 'denied' ? 'blocked' : 'off';
      window.localStorage.setItem(key, 'on');
    }
  } catch { return desktopMode(); }
  return desktopMode();
}

export function showDesktopNotice(onFocus: () => void): boolean {
  if (desktopMode() !== 'on') return false;
  try {
    if (!document.hidden && document.hasFocus()) return false;
    // 桌面提示可能显示在锁屏上。固定文案和标签，不写入任何任务信息。
    const notice = new window.Notification('协作任务有了新结果', {
      body: '点击查看工作台通知。', tag: 'agent-workspace.results',
    });
    notice.onclick = () => {
      try { window.focus(); } catch { /* 浏览器可能不允许页面抢占焦点。 */ }
      try { notice.close(); } catch { /* 提示可能已经被系统收起。 */ }
      onFocus();
    };
    return true;
  } catch { return false; }
}
