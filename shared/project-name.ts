// Windows 的 isAbsolute 也接收缺少盘符的 \目录，这种路径会落在服务启动时的磁盘上。
export function isWindowsProjectPath(value: string) {
  const path = value.replaceAll('/', '\\')
  return path.length <= 8192 && !/[\0\r\n]/.test(path) &&
    /^(?:[A-Za-z]:\\|\\\\(?![?.]\\)[^\\]+\\[^\\]+)/.test(path)
}

// 同一名称既用于创建目录，又会成为 Git 副本的目录名。网页提示和服务端校验共用这些规则。
export function projectNameError(name: string): string | undefined {
  if (!name.trim()) return '请填写项目名称。'
  if (name.length > 255) return '项目名称太长了，请缩短到 255 个字符以内。'
  if (name.trim() !== name || name.endsWith('.')) return '项目名称首尾不能有空格，末尾也不能有点。'
  if (/[<>:"/\\|?*]/.test(name)) return '项目名称不能包含以下字符 < > : " / \\ | ? *。'
  if (!name.isWellFormed() || /[\x00-\x1f\x7f]/.test(name)) return '项目名称中有无效字符，请重新输入。'
  if (/^\.git$/i.test(name) || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) {
    return '这是系统或 Git 的保留名称，请换一个项目名称。'
  }
}
