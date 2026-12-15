import ts from 'typescript'
import type { LocalCheck } from '../shared/local-checks.ts'

const limit = 256 * 1024
function decode(bytes: Buffer) {
  if (bytes.length > limit || bytes.includes(0)) return
  try { return new TextDecoder('utf-8', {fatal: true}).decode(bytes) } catch { return }
}

// 必须有成组且等长的三个标记，避免把文档里的分隔线当成未解决的冲突。
function conflicts(text: string) {
  let width = 0, middle = false, count = 0
  for (const line of text.split(/\r\n?|\n/)) {
    const marker = /^(<{7,}|={7,}|>{7,})(?:[ \t].*)?$/.exec(line)?.[1]
    if (!marker) continue
    if (marker[0] === '<') { width = marker.length; middle = false }
    else if (marker.length === width) {
      if (marker[0] === '=') middle = line.trimEnd() === marker
      else if (middle) { count++; width = 0; middle = false }
    }
  }
  return count
}

// 编译器只看到一个内存文件。禁止查找模块、类型包和项目配置，不生成或执行代码。
function diagnostics(ext: string, code: string) {
  const name = '/input.' + ext
  const file = ts.createSourceFile(name, code, ts.ScriptTarget.Latest)
  const program = ts.createProgram([name], {
    noEmit: true, noResolve: true, noLib: true, types: [], allowJs: true, jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.Latest,
  }, {
    getSourceFile: path => path === name ? file : undefined,
    readFile: path => path === name ? code : undefined,
    fileExists: path => path === name,
    getCanonicalFileName: path => path, useCaseSensitiveFileNames: () => true,
    getCurrentDirectory: () => '/', getDefaultLibFileName: () => '', getNewLine: () => '\n', writeFile() {},
  })
  return program.getSyntacticDiagnostics(file).map(d => d.code)
}

function inlineScripts(html: string) {
  const tokens = /<!--|<(script|textarea|style|title|template|noscript)(?=[\s>])[^<>]*>/gi
  const issues: number[] = []
  let checked = 0
  for (let token; (token = tokens.exec(html));) {
    const tag = token[1]?.toLowerCase()
    const close = tag ? new RegExp('</' + tag + '\\s*>', 'gi') : /-->/g
    const start = tokens.lastIndex
    close.lastIndex = start
    const end = close.exec(html)
    if (!end) return
    tokens.lastIndex = close.lastIndex
    if (tag !== 'script' || /\ssrc\s*=/i.test(token[0])) continue
    const type = /\stype\s*=\s*["']?([^\s"'>;]*)/i.exec(token[0])?.[1]?.toLowerCase()
    if (type && !['module', 'application/javascript', 'text/javascript'].includes(type)) continue
    const code = html.slice(start, end.index)
    if (!code.trim()) continue
    if (++checked > 16 || /<%|{%|\{\{/.test(code)) return
    for (const issue of diagnostics('js', code)) issues.push(issue)
  }
  // 可明确判定没有内联脚本时，新增的第一段脚本也应相对空基准检查。
  return checked ? issues : null
}

function syntax(path: string, text: string): number[] | null | undefined {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1].toLowerCase()
  if (ext === 'json') {
    if (/(?:^|\/)(?:[jt]sconfig(?:\.[^/]*)?|\.vscode\/[^/]+)\.json$/i.test(path)) {
      const {error} = ts.parseConfigFileTextToJson('config.json', text)
      return error ? [error.code] : []
    }
    try { JSON.parse(text); return [] } catch { return [1] }
  }
  if (ext === 'html' || ext === 'htm') return inlineScripts(text)
  if (ext && /^(?:[cm]?[jt]s|[jt]sx)$/.test(ext)) return diagnostics(ext, text)
}

// 用错误类别及其次数对照旧版。位置会随编辑移动，不把行号当成新问题的证据。
function added(issues: number[], old: number[]) {
  const remaining = new Map<number, number>()
  for (const code of old) remaining.set(code, (remaining.get(code) ?? 0) + 1)
  for (const code of issues) {
    const n = remaining.get(code)
    if (!n) return true
    remaining.set(code, n - 1)
  }
  return false
}

export function fileChecks(path: string, before: Buffer | null, after: Buffer | null): LocalCheck[] {
  if (!after) return [{id: 'file', label: '文件已删除', status: 'skip', detail: '请确认相关功能不再用到它。'}]
  const text = decode(after)
  if (text === undefined) return [{id: 'file', label: '读取文件', status: 'skip',
    detail: after.length > limit ? '文件超过 256 KB，这次没有检查。' : '这份文件无法按普通文字读取。'}]
  const old = before === null ? undefined : decode(before)
  const unknown = before !== null && old === undefined
  const count = conflicts(text)
  const marker = {id: 'conflict', label: '文件合并标记'}
  const checks: LocalCheck[] = [!count ? {...marker, status: 'pass', detail: '没有发现成组的冲突标记。'}
    : unknown || (old !== undefined && count <= conflicts(old))
      ? {...marker, status: 'skip', detail: '发现冲突标记，但不能确定是本次新增的。'}
      : {...marker, status: 'fail', detail: '两份改动可能还没合好，文件里留下了冲突标记。',
        fix: '逐处核对两边的改动，保留需要的内容，清理冲突标记。'}]

  const label = /\.html?$/i.test(path) ? '网页内的脚本语法' : /\.json$/i.test(path) ? 'JSON 格式' : '代码语法'
  const item = {id: 'syntax', label}
  try {
    const issues = syntax(path, text)
    if (!issues) checks.push({...item, status: 'skip', detail: '这次只查了冲突标记，没有检查语法。'})
    else if (!issues.length) checks.push({...item, status: 'pass', detail: '没有发现明显的格式或语法问题。'})
    else {
      const previous = old === undefined ? [] : syntax(path, old)
      if (unknown || previous === undefined || !added(issues, previous ?? [])) {
        checks.push({...item, status: 'skip', detail: '发现语法问题，但不能确定是本次新增的。'})
      } else checks.push({...item, status: 'fail', detail: '这版新增了格式或语法问题，可能无法正常打开。',
        fix: /\.json$/i.test(path) ? '检查修改过的键名、引号、逗号和括号，确保文件能正常读取。'
          : '检查改过的语句、括号和引号是否完整，修好后重新检查。'})
    }
  } catch {
    checks.push({...item, status: 'skip', detail: '没能读懂这份文件的语法，请再人工核对。'})
  }
  return checks
}
