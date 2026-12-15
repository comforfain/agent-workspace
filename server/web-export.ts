import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { componentBundle, reactLibraries } from './component-bundle.ts'
import type { ComponentSource } from './component-source.ts'
import { exportArchive } from './export-archive.ts'
import { httpError } from './http-input.ts'
import { checkPreviewText } from './preview-materials.ts'
import { offlineControls, offlineStyles } from './offline-controls.ts'

const resolve = createRequire(import.meta.url).resolve
const quick = '@jitl/quickjs-wasmfile-release-sync'
const unavailable = () => httpError(409, '无法准备离线运行库，请检查工作台安装。')

async function script(entry: 'page' | 'worker') {
  // 构建入口固定在工作台内。不向打包器传入候选目录、源码或项目配置。
  const {build} = await import('vite')
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, envFile: false,
    publicDir: false, logLevel: 'silent',
    build: {write: false, lib: {entry: 'web/offline-' + entry + '.ts', name: 'Offline', formats: ['iife']}},
  })
  const bundle = Array.isArray(result) ? result[0] : result
  if (!('output' in bundle) || bundle.output.length !== 1) throw unavailable()
  const chunk = bundle.output[0]
  if (chunk.type !== 'chunk' || !chunk.isEntry || chunk.imports.length || chunk.dynamicImports.length ||
    (entry === 'page' && /<\/script/i.test(chunk.code))) throw unavailable()
  return chunk.code.replaceAll('\r\n', '\n')
}

async function runtime() {
  const [page, worker, wasm, notices] = await Promise.all([
    script('page'), script('worker'), readFile(resolve(quick + '/wasm'), 'base64'),
    Promise.all(['react', 'react-dom', 'scheduler', quick].map(async name =>
      name + '\n' + await readFile(join(dirname(resolve(name + '/package.json')), 'LICENSE'), 'utf8'))),
  ])
  const hash = createHash('sha256').update(page).digest('base64')
  return {page, hash, worker, wasm, licenses: notices.join('\n\n'), libraries: reactLibraries()}
}

let cached: ReturnType<typeof runtime> | undefined

export async function exportWeb(component: ComponentSource, format: 'html' | 'zip', roots: string[], binding = '') {
  // 完整收集入口实际引用的模块，包括未改动的基准依赖。无关文件和任务元数据不进入成品。
  const files = [...Object.entries(component.modules), ...Object.entries(component.styles)].map(([path, content]) => {
    checkPreviewText(path, roots)
    checkPreviewText(content, roots)
    return {path: 'source/' + path, content}
  })
  if (!Object.hasOwn(component.modules, component.entry)) throw httpError(409, '已采纳版本缺少组件入口。')
  const source = componentBundle(component)
  const css = Object.values(component.styles).join('\n')
  // 同次采纳的两种格式可互相导入进度。仅导出指纹，不包含项目路径或任务标识。
  const scope = createHash('sha256').update(JSON.stringify(['progress-v1', binding, source, css])).digest('hex')
  const {page, hash, ...resources} = await (cached ??= runtime().catch(() => { cached = undefined; throw unavailable() }))
  // 内联数据永远不能终止 script 标签。CSP 只信任固定的宿主代码和内嵌 Worker。
  const data = JSON.stringify({...resources, source, css, scope}).replaceAll('<', '\\u003c')
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' +
    "default-src 'none'; script-src 'sha256-" + hash + "' 'wasm-unsafe-eval'; worker-src blob:; " +
    "frame-src 'self'; connect-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'" +
    '"><title>离线网页</title><style>' + offlineStyles + '</style></head>' +
    '<body><p role="status">正在打开网页…</p><iframe title="网页" sandbox="allow-same-origin" referrerpolicy="no-referrer" hidden></iframe>' +
    offlineControls +
    '<script id="page-data" type="application/json">' + data + '</script><script>' + page + '</script></body></html>'
  if (format === 'html') return Buffer.from(html)
  return exportArchive([
    {path: 'index.html', content: html},
    {path: '打开说明.txt', content: [
      '解压后用浏览器打开 index.html，可离线操作。请留意网页底部的保存状态。',
      '支持保存时，在原浏览器重新打开同一文件可以继续。进度可能含输入内容，请勿填写敏感信息。',
      '移动文件、清理浏览器数据或换设备前，先在“管理进度”里导出备份。在相同版本的网页中可导入备份。',
      '浏览器限制存储时请手动备份。使用子组件状态或复杂数据的网页可能仅支持本次使用。',
      '组件入口位于 source/' + component.entry + '，所需的本地模块和样式保留了原目录结构。',
      '可以把 source 中的文件放进 React 项目继续编辑。修改源码不会自动改写已经生成的 index.html。',
    ].join('\r\n')},
    {path: 'LICENSES.txt', content: resources.licenses}, ...files,
  ])
}
