import ts from 'typescript'
import { allowedPreviewPath } from '../shared/preview.ts'
import { gitObject, type CandidateSnapshot } from './competition-diff.ts'
import { httpError } from './http-input.ts'

export interface ComponentSource {
  entry: string
  modules: Record<string, string>
  imports: Record<string, Record<string, string>>
  styles: Record<string, string>
}

const fileLimit = 128 * 1024
const totalLimit = 1024 * 1024
const fileCount = 32
const extensions = ['.ts', '.tsx', '.js', '.jsx']
const entryName = /(?:^|\/)(preview|app)\.[jt]sx$/i
const cssName = /\.css$/i
const restricted = /(?:^|[-_./])(?:configs?|tsconfig|jsconfig|(?:api|private|secret)[-_]?key|(?:access|refresh)[-_]?token)(?:[-_./]|$)/i
const allowed = (name: string) => /\.(?:[jt]sx?|css)$/i.test(name) && !/\.d\.ts$/i.test(name)
  && allowedPreviewPath(name) && !restricted.test(name)
const unavailable = (message: string) => httpError(409, message)
// 只有组件本身的问题才允许触发模型修复，读取基准和资源上限等错误直接停止。
export class ComponentProblem extends Error {
  readonly statusCode = 409
}
const unsupported = '组件预览只支持 React、项目内的相对路径模块和普通 CSS，请精简依赖或提供 preview.html。'

function order(a: string, b: string) {
  const rank = (name: string) => /(?:^|\/)preview\.[jt]sx$/i.test(name) ? 0 : 1
  return rank(a) - rank(b) || a.split('/').length - b.split('/').length || a.localeCompare(b)
}

function typeOnly(node: ts.ImportDeclaration | ts.ExportDeclaration) {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (ts.isImportClause(clause) && clause.name) return false
  const bindings = ts.isImportClause(clause) ? clause.namedBindings : clause.exportClause
  return bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
    && bindings.elements.length > 0 && bindings.elements.every(item => item.isTypeOnly)
}

// 只解析静态导入和再导出。类型引用无需读取，模块解析也不使用项目的 tsconfig、插件或包管理器。
function references(name: string, code: string) {
  const local = new Set<string>()
  let error: string | undefined
  function check(node: ts.Node) {
    if (ts.isImportEqualsDeclaration(node) || (ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      error = '组件预览不支持动态 import() 或 require()，请使用静态 import。'
    }
    ts.forEachChild(node, check)
  }
  try {
    const file = ts.createSourceFile(name, code, ts.ScriptTarget.Latest)
    check(file)
    for (const node of file.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
      if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier) || typeOnly(node)) continue
      const request = node.moduleSpecifier.text
      if (request === 'react' || request === 'react/jsx-runtime') continue
      if (!/^\.\.?\//.test(request)) error = unsupported
      else if (cssName.test(request) && (!ts.isImportDeclaration(node) || node.importClause || /\.module\.css$/i.test(request))) {
        error = "组件预览仅支持用 import './style.css' 引入普通样式，不支持 CSS 模块。"
      } else local.add(request)
    }
  } catch {
    throw new ComponentProblem('组件源码无法解析，请检查语法或简化嵌套。')
  }
  return { local, error }
}

function paths(from: string, request: string) {
  if (request.length > 512) return []
  const dir = from.split('/').slice(0, -1)
  // 允许兄弟目录间的相对引用，绝不把原始说明符作为文件系统路径或 Git 参数。
  const parts = request.split('/')
  while (parts[0] === '.' || parts[0] === '..') {
    if (parts.shift() === '..' && !dir.pop()) return []
  }
  const name = [...dir, ...parts].join('/')
  if (!parts.length || !allowedPreviewPath(name) || restricted.test(name)) return []
  if (/\.js$/i.test(name)) return [name, ...['.ts', '.tsx', '.jsx'].map(ext => name.slice(0, -3) + ext)]
  if (/\.jsx$/i.test(name)) return [name, name.slice(0, -4) + '.tsx']
  if (allowed(name)) return [name]
  return [name, name + '/index'].flatMap(stem => extensions.map(ext => stem + ext))
}

export async function readComponentSource(project: string, snapshot: CandidateSnapshot): Promise<ComponentSource | undefined> {
  const files = new Map<string, Buffer | { oid: string; size: number }>()
  const changes = new Set<string>()
  for (const file of snapshot.files) {
    if (!allowed(file.path)) continue
    changes.add(file.path)
    if (file.content) files.set(file.path, file.content)
  }
  if (!changes.size) return

  // 树只提供候选路径、对象 ID 和长度。仅按依赖读取普通 blob，删除也覆盖基准，不回退到磁盘。
  let indexed = false
  async function indexBase() {
    if (indexed) return
    const tree = await gitObject(project, ['ls-tree', '-r', '-l', '-z', snapshot.baseCommit], 16 * 1024 * 1024)
      .catch(() => { throw unavailable('无法读取组件预览的基准文件清单，请检查基准版本或提供 preview.html。') })
    for (const row of tree.toString('utf8').split('\0')) {
      const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t(.+)$/.exec(row)
      if (!match || changes.has(match[3]) || !allowed(match[3])) continue
      files.set(match[3], { oid: match[1], size: Number(match[2]) })
    }
    indexed = true
  }

  let entries = [...files.keys()].filter(name => entryName.test(name))
  if (!entries.length) {
    await indexBase()
    entries = [...files.keys()].filter(name => entryName.test(name))
  }
  for (const entry of entries.sort(order).slice(0, 8)) {
    const source: ComponentSource = { entry, modules: {}, imports: {}, styles: {} }
    const visited = new Set<string>()
    let relevant = false
    let error: string | undefined
    let total = 0
    async function visit(name: string) {
      if (visited.has(name)) return
      visited.add(name)
      relevant ||= changes.has(name)
      if (visited.size > fileCount) throw unavailable('组件预览最多读取 32 个文件，请减少依赖。')
      const file = files.get(name)!
      const size = Buffer.isBuffer(file) ? file.length : file.size
      if (size > fileLimit) throw unavailable('组件预览的单个文件不得超过 128 KiB。')
      total += size
      if (total > totalLimit) throw unavailable('组件预览文件合计不得超过 1 MiB。')
      const bytes = Buffer.isBuffer(file) ? file : await gitObject(project, ['cat-file', 'blob', file.oid], fileLimit)
        .catch(() => { throw unavailable('无法读取组件预览的基准文件，请检查基准版本。') })
      let code: string
      try {
        code = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        throw unavailable('组件和样式必须是 UTF-8 文本。')
      }
      if (code.includes('\0')) throw unavailable('组件和样式必须是 UTF-8 文本。')
      if (cssName.test(name)) {
        source.styles[name] = code
        return
      }
      if (name === entry && !code.trim()) throw new ComponentProblem('组件预览入口不能为空。')
      source.modules[name] = code
      source.imports[name] = {}
      const refs = references(name, code)
      error ??= refs.error
      for (const request of refs.local) {
        const choices = paths(name, request)
        if (!choices.length) {
          error ??= unsupported
          continue
        }
        if (!files.has(choices[0])) await indexBase()
        const target = choices.find(choice => files.has(choice))
        if (!target) {
          relevant ||= choices.some(choice => changes.has(choice))
          error ??= '未找到可预览的本地依赖，请检查相对路径、文件类型和方案中的文件。'
          continue
        }
        source.imports[name][request] = target
        await visit(target)
      }
    }
    try {
      await visit(entry)
    } catch (reason) {
      if (relevant || (reason as { statusCode?: number }).statusCode !== 409) throw reason
      continue
    }
    // 不能用仓库中与本次方案毫无关联的应用充当预览。
    if (!relevant) continue
    if (error) throw new ComponentProblem(error)
    return source
  }
}
