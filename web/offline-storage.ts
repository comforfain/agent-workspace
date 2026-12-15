export const maxProgressBytes = 128 * 1024;
// 进度作为字符串写入 JSON。引号、反斜线和空白转义后最多占原来的两倍。
export const maxBackupBytes = 2 * maxProgressBytes + 256;
const backupFormat = 'agent-workspace.offline-progress.v1';
const encoder = new TextEncoder();

function withinLimit(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && encoder.encode(value).byteLength <= limit;
}

// 只遍历 JSON.parse 的结果。限制嵌套层数，并阻止对象合并时可能改变原型的键。
function safeValue(value: unknown, depth: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value !== 'object') return true;
  if (depth >= 32) return false;
  if (Array.isArray(value)) return value.every(item => safeValue(item, depth + 1));
  return Object.entries(value).every(([key, item]) =>
    key !== '__proto__' && key !== 'prototype' && key !== 'constructor' && safeValue(item, depth + 1));
}

export function validProgress(value: unknown): value is string {
  if (!withinLimit(value, maxProgressBytes)) return false;
  try {
    const states: unknown = JSON.parse(value);
    return Array.isArray(states) && states.length > 0 && states.length <= 128 &&
      states.every(item => safeValue(item, 0));
  } catch { return false; }
}

type ProgressStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type ReadResult = {status: 'saved'; progress: string} | {status: 'empty' | 'invalid' | 'blocked'};

export function progressStorage(scope: string, pathname: string, getStorage: () => ProgressStore) {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw new TypeError('网页进度标识无效。');
  const key = backupFormat + '.' + scope + '.' + pathname;
  // 以本页最后一次成功读取或写入的原文为准。发现外部变动后，后续自动保存也不能覆盖它。
  let previous: string | null = null;
  let corrupt = false;

  function read(): ReadResult {
    try {
      previous = getStorage().getItem(key);
      corrupt = previous !== null && !validProgress(previous);
      if (previous === null) return {status: 'empty'};
      if (corrupt) return {status: 'invalid'};
      return {status: 'saved', progress: previous};
    } catch { return {status: 'blocked'}; }
  }

  function write(progress: string): 'saved' | 'conflict' | 'blocked' | 'invalid' {
    if (!validProgress(progress)) return 'invalid';
    try {
      const storage = getStorage();
      if (storage.getItem(key) !== previous) return 'conflict';
      if (corrupt) return 'invalid';
      if (progress !== previous) storage.setItem(key, progress);
      previous = progress;
      return 'saved';
    } catch { return 'blocked'; }
  }

  function clear(): 'empty' | 'conflict' | 'blocked' {
    try {
      const storage = getStorage();
      if (storage.getItem(key) !== previous) return 'conflict';
      if (previous !== null) storage.removeItem(key);
      previous = null;
      corrupt = false;
      return 'empty';
    } catch { return 'blocked'; }
  }

  function backup(progress: string): string {
    if (!validProgress(progress)) throw new TypeError('网页进度无效。');
    return JSON.stringify({format: backupFormat, scope, progress});
  }

  function parseBackup(text: string): string | undefined {
    if (!withinLimit(text, maxBackupBytes)) return;
    try {
      const data = JSON.parse(text);
      if (data?.format === backupFormat && data.scope === scope && Object.keys(data).length === 3 &&
          validProgress(data.progress)) return data.progress;
    } catch { /* 忽略文件内容，保留当前页面进度。 */ }
  }

  return {read, write, clear, backup, parseBackup};
}
