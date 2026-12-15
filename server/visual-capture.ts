import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstat, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { LayoutIssue, LayoutSample } from '../shared/layout.ts'
import type { PreviewSource } from '../shared/preview.ts'
import { visualSizes, type VisualSize } from '../shared/visual.ts'
import { httpError } from './http-input.ts'
import { isVisualCount } from './visual-png.ts'
import { splitSheet } from './visual-sheet.ts'

export type VisualCapture = (sources: PreviewSource[], size: VisualSize, signal: AbortSignal) => Promise<Buffer[]>
const run = promisify(execFile)

async function browserPath() {
  const candidates = process.platform === 'win32' ? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ] : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/chromium', '/opt/google/chrome/chrome']
  for (const path of candidates) {
    try {
      if ((await lstat(path)).isFile() && !relative(path, await realpath(path))) return path
    } catch { /* 继续查找受支持的系统安装位置。 */ }
  }
  throw httpError(409, '本机未找到可用的 Chrome 或 Edge，仍可直接对比各版网页。')
}

let renderer: string | undefined
async function rendererScript() {
  if (renderer) return renderer
  // 只打包工作台自身的净化器。既不加载项目配置，也不向候选目录写入构建文件。
  const {build} = await import('vite')
  const bundle = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, envFile: false, logLevel: 'silent',
    build: {write: false, lib: {entry: 'web/visual-render.ts', name: 'AwVisual', formats: ['iife']}},
  })
  const output = Array.isArray(bundle) ? bundle[0] : bundle
  const entry = 'output' in output && output.output.find(file => file.type === 'chunk' && file.isEntry)
  if (!entry || entry.type !== 'chunk' || entry.imports.length || /<\/script/i.test(entry.code)) {
    throw httpError(409, '无法加载本机截图组件。')
  }
  renderer = entry.code
  return renderer
}

export async function visualDocument(sources: PreviewSource[], size: VisualSize, measure = false) {
  const {width, height} = visualSizes[size]
  const nonce = randomBytes(24).toString('base64')
  // 受信脚本是唯一持有 nonce 的脚本。网页数据不含路径、会话标识或候选代码。
  const data = JSON.stringify(sources.map(({entry, html, styles, images}) => ({entry, html, styles, images})))
    .replaceAll('<', '\\u003c')
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    "default-src 'none'; script-src 'nonce-" + nonce + "'; frame-src 'self'; img-src data:; style-src 'unsafe-inline'; " +
    "base-uri 'none'; form-action 'none'; object-src 'none'" + '">' +
    '<style>body{margin:0;display:flex;overflow:hidden}iframe{border:0;flex:none;width:' + width + 'px;height:' + height +
    'px}#ready{position:absolute;inset:auto 0 0;height:1px}</style><body' + (measure ? ' data-measure' : '') + '><div id="ready"></div>' +
    '<script id="sources" type="application/json">' + data + '</script><script nonce="' + nonce + '">' +
    await rendererScript() + '</script>'
}

const kinds = new Set<LayoutIssue['kind']>(['orphan', 'clipped', 'overflow', 'small', 'contrast'])
const invalid = () => httpError(409, '本机浏览器未能完整测量首屏排版。')

// 只读取宿主在所有沙箱加载后写出的统计。禁止将浏览器原始输出、任意字段或页面正文带回工作台。
function readMeasurements(raw: string, count: number): LayoutSample[] {
  const result = raw.match(/<output id="layout-samples">([^<]{1,2048})<\/output>/)?.[1]
  if (!result) throw invalid()
  const samples = JSON.parse(result)
  const valid = (v: number) => Number.isSafeInteger(v) && v >= 0 && v <= 5 * 1024 * 1024
  if (!Array.isArray(samples) || samples.length !== count) throw invalid()
  return samples.map(({headings, controls, textLength, issues}: LayoutSample) => {
    if (![headings, controls, textLength].every(valid) || !Array.isArray(issues) || issues.length > kinds.size) throw invalid()
    const seen = new Set()
    return {headings, controls, textLength, issues: issues.map(({kind, count}) => {
      if (!kinds.has(kind) || seen.has(kind) || !valid(count) || !count) throw invalid()
      seen.add(kind)
      return {kind, count}
    })}
  })
}

export const captureVisual: VisualCapture = (sources, size, signal) => render(sources, size, signal, 'capture')

export function measureLayout(sources: PreviewSource[], size: VisualSize, signal: AbortSignal): Promise<LayoutSample[]> {
  return render(sources, size, signal, 'layout')
}

function render(sources: PreviewSource[], size: VisualSize, signal: AbortSignal, mode: 'layout'): Promise<LayoutSample[]>
function render(sources: PreviewSource[], size: VisualSize, signal: AbortSignal, mode: 'capture'): Promise<Buffer[]>
async function render(sources: PreviewSource[], size: VisualSize, signal: AbortSignal,
  mode: 'layout' | 'capture'): Promise<LayoutSample[] | Buffer[]> {
  signal.throwIfAborted()
  const count = sources.length
  const measure = mode === 'layout'
  if (measure && count !== 1 && count !== 2) throw invalid()
  const sheetCount = isVisualCount(count) ? count : undefined
  if (!measure && !sheetCount) throw httpError(409, '请准备两版或三版网页后再截图。')
  const browser = await browserPath()
  const {width, height} = visualSizes[size]
  const dir = await mkdtempDisposable(join(tmpdir(), 'aw-first-frame-'))
  try {
    const file = join(dir.path, 'pages.html')
    const sheet = join(dir.path, 'sheet.png')
    await writeFile(file, await visualDocument(sources, size, measure), {flag: 'wx', signal})
    // 单次启动、独立临时配置，浏览器只打开本机生成的固定文档。保留浏览器沙箱。
    const {stdout} = await run(browser, ['--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--disable-extensions', '--disable-sync', '--disable-component-update', '--no-pings', '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND', '--force-device-scale-factor=1', '--force-color-profile=srgb',
      '--hide-scrollbars', '--user-data-dir=' + join(dir.path, 'profile'),
      '--run-all-compositor-stages-before-draw',
      '--window-size=' + width * count + ',' + (height + 1), measure ? '--dump-dom' : '--screenshot=' + sheet, pathToFileURL(file).href],
    {cwd: dir.path, windowsHide: true, signal, timeout: 25000, maxBuffer: 256 * 1024})
    signal.throwIfAborted()
    if (measure) return readMeasurements(stdout, count)
    const stat = await lstat(sheet)
    if (!stat.isFile() || stat.size > count * 4 * 1024 * 1024) throw httpError(409, '本机截图无效或过大。')
    return splitSheet(await readFile(sheet, {signal}), size, sheetCount)
  } catch (error) {
    signal.throwIfAborted()
    if ((error as {statusCode?: number}).statusCode === 409) throw error
    if (measure) throw invalid()
    throw httpError(409, '本机浏览器未能生成截图，请稍后再试。没有发送图片。')
  } finally { await dir.remove() }
}
