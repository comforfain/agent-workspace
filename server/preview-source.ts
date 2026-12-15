import { allowedPreviewPath as allowed, previewPath, type PreviewSource } from '../shared/preview.ts'
import { candidatePlan } from './acceptance.ts'
import { baseFiles, captureSnapshot, gitObject, type CandidateSnapshot } from './competition-diff.ts'
import type { Competition } from './competition-store.ts'
import { httpError } from './http-input.ts'
import { readComponentSource, type ComponentSource } from './component-source.ts'
import type { Task } from './task-store.ts'

const htmlLimit = 256 * 1024
const cssLimit = 128 * 1024
const imageLimit = 1024 * 1024
const totalLimit = 2 * 1024 * 1024
const imageName = /\.(png|jpe?g|webp|gif)$/i
const htmlName = /\.html?$/i
const unavailable = (reason: string) => httpError(409, reason)

function text(bytes: Buffer) {
  if (bytes.includes(0)) return
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return }
}

function imageType(name: string, bytes: Buffer) {
  if (/\.png$/i.test(name) && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png'
  if (/\.jpe?g$/i.test(name) && bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpeg'
  if (/\.gif$/i.test(name) && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'gif'
  if (/\.webp$/i.test(name) && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp'
}

function remember(names: Set<string>, from: string, reference: string, extension: RegExp, count: number) {
  const name = previewPath(from, reference)
  if (!name || !extension.test(name) || !allowed(name)) return
  names.add(name)
  if (names.size > count) throw unavailable('页面引用的本地资源过多，最多可预览 8 份样式和 24 张图片。')
}

function cssImages(images: Set<string>, from: string, css: string) {
  const tokens = /\/\*|url\(\s*(?:"([^"]{1,1024})"|'([^']{1,1024})'|([^\s"'()]{1,1024}))\s*\)/gi
  let match
  while ((match = tokens.exec(css))) {
    if (match[0] === '/*') {
      const end = css.indexOf('*/', tokens.lastIndex)
      if (end < 0) break
      tokens.lastIndex = end + 2
    } else remember(images, from, match[1] ?? match[2] ?? match[3], imageName, 24)
  }
}

// 这里只发现静态资源，不把标记解释为可信内容。浏览器端另行隔离并净化 HTML 和样式。
function references(entry: string, html: string) {
  const styles = new Set<string>()
  const images = new Set<string>()
  const tags = /<!--|<([a-z][\w:.-]*)(?=[\s/>])([^<>]*)>/gi
  let tag
  while ((tag = tags.exec(html))) {
    if (tag[0] === '<!--') {
      const end = html.indexOf('-->', tags.lastIndex)
      if (end < 0) break
      tags.lastIndex = end + 3
      continue
    }
    const name = tag[1].toLowerCase()
    if (['style', 'script', 'textarea', 'title', 'noscript', 'template', 'iframe', 'object'].includes(name)) {
      const close = new RegExp('</' + name + '\\s*>', 'gi')
      close.lastIndex = tags.lastIndex
      const end = close.exec(html)
      if (!end) break
      if (name === 'style') cssImages(images, entry, html.slice(tags.lastIndex, end.index))
      tags.lastIndex = close.lastIndex
      continue
    }
    const attributes = new Map<string, string>()
    for (const attr of tag[2].matchAll(/([^\s"'=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      attributes.set(attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? '')
    }
    if (name === 'link' && attributes.get('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')) {
      remember(styles, entry, attributes.get('href') ?? '', /\.css$/i, 8)
    }
    if (name === 'img') remember(images, entry, attributes.get('src') ?? '', imageName, 24)
    if (attributes.has('style')) cssImages(images, entry, attributes.get('style')!)
  }
  return { styles, images }
}

function rank(name: string) {
  return /(?:^|\/)preview\.html?$/i.test(name) ? 0 : /(?:^|\/)index\.html?$/i.test(name) ? 1 : 2
}

const directory = (name: string) => name.slice(0, name.lastIndexOf('/') + 1)

async function page(project: string, snapshot: CandidateSnapshot) {
  const changes = new Map(snapshot.files.map(file => [file.path, file.content]))
  // 修改和删除都覆盖基准；其余文件只从冻结提交的普通 blob 获取，绝不打开忽略文件或跟随链接。
  async function* files(names: string[], limit: number) {
    const originals = await baseFiles(project, snapshot.baseCommit, names.filter(name => !changes.has(name)))
    for (const name of names) {
      const original = originals.get(name)
      if (original && !['100644', '100755'].includes(original.mode)) continue
      const content = changes.get(name)
      if ((content?.length ?? original?.size ?? 0) > limit) {
        if (htmlName.test(name) && original) continue
        throw unavailable('预览文件过大，HTML、单份样式和单张图片分别限 256 KiB、128 KiB 和 1 MiB。')
      }
      const bytes = content ?? (original && await gitObject(project, ['cat-file', 'blob', original.oid], limit))
      if (bytes) yield { name, bytes }
    }
  }

  const changed = [...changes.keys()].filter(name => changes.get(name) && allowed(name))
  let entries = changed.filter(name => htmlName.test(name))
  const useBaseline = !entries.length
  const assets = changed.filter(name => /\.css$/i.test(name) || imageName.test(name))
  if (useBaseline && assets.length) {
    const tree = await gitObject(project, ['ls-tree', '-r', '-z', '--name-only', snapshot.baseCommit], 16 * 1024 * 1024)
    // 不允许向上引用，因此不用读取其他目录中的同名入口。
    entries = tree.toString('utf8').split('\0').filter(name => htmlName.test(name) && !changes.has(name) && allowed(name)
      && assets.some(asset => asset.startsWith(directory(name))))
  }
  entries.sort((a, b) => rank(a) - rank(b) || a.split('/').length - b.split('/').length || a.localeCompare(b))
  for await (const { name: entry, bytes } of files(entries.slice(0, 8), htmlLimit)) {
    const html = text(bytes)
    if (!html?.trim()) {
      if (useBaseline) continue
      throw unavailable('预览入口必须是非空的 UTF-8 HTML 文本。')
    }
    const refs = references(entry, html)
    // 只有样式或图片有改动时，不能把仓库中与本次实现无关的旧页面当成产物。
    if (useBaseline && !assets.some(name => refs.styles.has(name) || refs.images.has(name)
      || imageName.test(name) && [...refs.styles].some(style => name.startsWith(directory(style))))) continue
    const styles: Record<string, string> = {}
    const images: Record<string, string> = {}
    let total = bytes.length
    for await (const { name, bytes } of files([...refs.styles], cssLimit)) {
      const css = text(bytes)
      if (css === undefined) throw unavailable('页面样式必须是 UTF-8 文本。')
      styles[name] = css
      total += bytes.length
      cssImages(refs.images, name, css)
    }
    if (useBaseline && !assets.some(name => refs.styles.has(name) || refs.images.has(name))) continue
    for await (const { name, bytes } of files([...refs.images], imageLimit)) {
      const type = imageType(name, bytes)
      if (!type) continue
      total += bytes.length
      if (total > totalLimit) throw unavailable('页面和本地资源合计超过 2 MiB，无法预览。')
      images[name] = 'data:image/' + type + ';base64,' + bytes.toString('base64')
    }
    return { entry, html, styles, images }
  }
  throw unavailable('未找到可预览的静态网页。请在方案中提供 preview.html、index.html 或其他 HTML 页面。')
}

async function previewPages(project: string, snapshot: CandidateSnapshot) {
  let component: ComponentSource | undefined
  let componentNotice: string | undefined
  if (snapshot.files.some(file => /\.(?:[jt]sx?|css)$/i.test(file.path))) {
    try { component = await readComponentSource(project, snapshot) }
    catch (reason) {
      if (!(reason instanceof Error) || (reason as {statusCode?: number}).statusCode !== 409) throw reason
      componentNotice = reason.message
    }
  }
  try {
    return { page: { ...await page(project, snapshot), ...(componentNotice && {componentNotice}) }, component }
  } catch (reason) {
    if (!component) {
      if (componentNotice) throw unavailable(componentNotice)
      throw reason
    }
    return { page: {entry: component.entry, html: '', styles: {}, images: {}}, component }
  }
}

export async function readPreviewSnapshot(task: Task, project: string, dataDir: string, desktopRoot: string,
  record: Competition, candidateId: string) {
  const candidate = record.candidates.find(item => item.id === candidateId)
  if (record.taskId !== task.id || !candidate) throw httpError(404, '本任务没有该方案。')
  const execution = candidate.executions.at(-1)
  if (task.status !== 'ready' || (record.target && record.target.head !== task.baseCommit)
    || (candidate.kind === 'fusion' ? candidate.slot !== 'C' : !['A', 'B'].includes(candidate.slot))) {
    throw unavailable('方案与当前任务或基准版本不匹配。')
  }
  if (!execution?.finishedAt || execution.slot !== candidate.slot || !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(execution.status)) {
    throw unavailable('请等待本次执行结束后再预览。')
  }
  const lane = record.acceptance?.lanes.find(item => item.candidateId === candidateId || item.slot === candidate.slot)
  const priorFusionRun = candidate.kind === 'fusion' && record.fusion?.baseRunId === record.acceptance?.id
  if (record.acceptance && (!lane ? !priorFusionRun : lane.candidateId !== candidateId || lane.slot !== candidate.slot
    || lane.executionId !== execution.id || (lane.snapshot && lane.snapshot.baseCommit !== task.baseCommit))) {
    throw unavailable('验收与当前方案或执行不匹配，请重新验收。')
  }
  const plan = candidatePlan(task, project, dataDir, desktopRoot, candidate)
  try {
    const snapshot = await captureSnapshot(project, plan, task.baseCommit).catch((reason: unknown) => {
      // Git、文件系统及过滤器的原始诊断可能包含本机路径或仓库配置，只转发固定提示。
      if (reason instanceof Error && /^(?:候选快照|工作区 HEAD |生成快照期间|候选工作区存在|工作区的仓库或分支|任务工作区不存在)/.test(reason.message)) throw reason
      throw unavailable('无法核实方案工作区，请检查 Git 登记、任务基准和文件状态。')
    })
    if (lane?.snapshot) {
      if (lane.snapshot.hash !== snapshot.hash) throw unavailable('工作区内容与验收快照不一致，请重新验收后再预览。')
    } else {
      const files = new Map(execution.files.map(file => [file.path, file.status]))
      if (files.size !== snapshot.files.length || snapshot.files.some(file => files.get(file.path) !== file.status)) {
        throw unavailable('工作区改动清单与执行记录不一致，请重新验收。')
      }
    }
    return { snapshot, identity: { candidateId, executionId: execution.id, slot: candidate.slot, snapshotHash: snapshot.hash } }
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) throw error
    throw unavailable('无法读取方案工作区或任务基准，请核对 Git 工作区。')
  }
}

export async function previewFromSnapshot(project: string, {snapshot, identity}: Awaited<ReturnType<typeof readPreviewSnapshot>>):
  Promise<{ source: PreviewSource; snapshot: CandidateSnapshot; component?: ComponentSource }> {
  if (snapshot.hash !== identity.snapshotHash) throw unavailable('页面版本与记录不匹配。')
  try {
    const {page, component} = await previewPages(project, snapshot)
    return {source: {...identity, ...page}, snapshot, component}
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) throw error
    throw unavailable('无法读取方案页面或任务基准。')
  }
}

export async function readPreviewCandidate(...args: Parameters<typeof readPreviewSnapshot>) {
  return previewFromSnapshot(args[1], await readPreviewSnapshot(...args))
}

export async function readPreviewSource(...args: Parameters<typeof readPreviewCandidate>): Promise<PreviewSource> {
  return (await readPreviewCandidate(...args)).source
}
