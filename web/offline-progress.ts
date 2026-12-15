import {maxBackupBytes, progressStorage} from './offline-storage.ts';

type Prepared = {progress: string | null; show: () => void};
const labels = {
  empty: '支持自动保存 · 仅限此浏览器',
  saved: '进度已保存在此浏览器',
  blocked: '无法自动保存，请手动导出备份',
  conflict: '别处已更新，请备份后刷新',
  invalid: '原进度无法读取，已暂停自动保存',
  unsupported: '当前页面状态无法保存，刷新前请留意',
};

export function progressControls(scope: string, prepare: (progress?: string) => Promise<Prepared>) {
  const storage = progressStorage(scope, location.pathname, () => localStorage);
  const footer = document.querySelector('footer')!;
  const dialog = document.querySelector('dialog')!;
  const label = document.querySelector('#save-state')!;
  const feedback = document.querySelector('#feedback')!;
  const file = document.querySelector<HTMLInputElement>('#file')!;
  const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!;
  let current: string | null = null;
  let protect = false;
  let busy = false;
  let importing = false;

  function report(progress: string | null, status?: keyof typeof labels) {
    current = progress;
    button('backup').disabled = !progress;
    label.textContent = labels[protect ? 'invalid' : !progress ? 'unsupported' : status ?? storage.write(progress)];
    footer.hidden = false;
  }

  async function open() {
    const record = storage.read();
    let page: Prepared;
    protect = record.status === 'invalid';
    if (record.status === 'saved') {
      try { page = await prepare(record.progress); }
      catch {
        // 环境变化或旧数据无法渲染时，用干净的运行时打开，并保留原始记录。
        protect = true;
        page = await prepare();
      }
    } else page = await prepare();
    page.show();
    report(page.progress, record.status);
    if (!protect && record.status === 'saved') label.textContent = '已恢复上次进度 · 仅限此浏览器';
  }

  function pending(value: boolean) {
    busy = value;
    button('manage').disabled = value;
  }
  button('manage').onclick = () => {
    feedback.textContent = label.textContent;
    dialog.showModal();
  };
  button('close').onclick = () => dialog.close();
  dialog.oncancel = event => { if (importing) event.preventDefault(); };
  button('backup').onclick = () => {
    if (!current || busy || importing) return;
    const link = document.createElement('a');
    const blob = new Blob([storage.backup(current)], {type: 'application/json'});
    link.href = URL.createObjectURL(blob);
    link.download = '网页进度-' + scope.slice(0, 8) + '.json';
    try {
      link.click();
      feedback.textContent = '已请求下载备份，请查看浏览器下载记录。';
    } finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
  };
  button('restore').onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files?.[0];
    file.value = '';
    if (!selected || busy || importing || !dialog.open) return;
    importing = true;
    dialog.inert = true;
    try {
      const progress = selected.size <= maxBackupBytes && storage.parseBackup(await selected.text());
      if (!progress) {
        feedback.textContent = '备份无效或网页版本不同。当前进度已保留。';
        return;
      }
      if (!window.confirm('导入会替换本页当前进度。请只使用自己的备份，确认导入吗？')) return;
      feedback.textContent = '正在检查备份…';
      // 在独立 Worker 中先验证首屏。失败时保留原有页面、交互和存储。
      const page = await prepare(progress);
      page.show();
      report(page.progress);
      feedback.textContent = '已导入。' + label.textContent;
    } catch {
      feedback.textContent = '无法打开这份备份。当前进度已保留。';
    } finally {
      importing = false;
      dialog.inert = false;
    }
  };
  button('reset').onclick = () => {
    if (busy || importing || !window.confirm('清空此文件在当前浏览器的进度，并恢复初始页面？此操作无法撤销。')) return;
    const result = storage.clear();
    if (result === 'empty') location.reload();
    else feedback.textContent = result === 'conflict' ? labels.conflict : '浏览器不允许清除进度。';
  };
  return {open, report, pending};
}
