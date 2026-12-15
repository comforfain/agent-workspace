import {createHash} from 'node:crypto'
import {lstat, realpath} from 'node:fs/promises'
import {isAbsolute, join, relative} from 'node:path'
import {baseFiles, gitObject, snapshotHash, snapshotLimits, type CandidateSnapshot} from './competition-diff.ts'
import {httpError} from './http-input.ts'
import {sensitiveContents} from './project-scope.ts'

const page = 'dns_rule_engine/web_ui.html'
const test = 'tests/test_web_ui_races.js'
const limits = new Map([[page, 1024 * 1024], [test, 16 * 1024]])
// 隔离执行器只实现了这套测试依赖的接口。升级时须同时核对脚本和两种模式的断言。
const trusted = 'e9689cea50fb8e9bb819dd1a39989134f0b180c6979315305f6c5382c11cfc5b'
const regular = (mode: string) => mode === '100644' || mode === '100755'
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const invalid = () => httpError(409, '没能核对页面或测试文件，请重新打开任务，确认文件完整。')

function decode(bytes: Buffer) {
  const text = new TextDecoder('utf8', {fatal:true, ignoreBOM:true}).decode(bytes)
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text) || sensitiveContents(bytes)) throw invalid()
  return text
}

// Git 只读取任务开始时的两个路径。磁盘上的现有文件和之前执行留下的临时文件都不能补位。
async function readInputs(project: string, {baseCommit, files, hash}: CandidateSnapshot) {
  if (!isAbsolute(project) || !oid.test(baseCommit) || files.length > snapshotLimits.files ||
      snapshotHash(baseCommit, files) !== hash) throw invalid()
  const edits = new Map<string, {added:boolean; bytes:Buffer}>()
  for (const file of files) {
    const name = file.path
    const limit = limits.get(name)
    if (!limit) {
      if (limits.has(name.toLowerCase()) || /(^|\/)\.{1,2}(\/|$)|[\\:\x00-\x1f]|^\/|\/\//.test(name)) throw invalid()
      continue
    }
    if (edits.has(name) || !regular(file.mode) || !['added','modified'].includes(file.status) ||
        !Buffer.isBuffer(file.content) || !file.content.length || file.content.length > limit ||
        digest(file.content) !== file.hash) throw invalid()
    edits.set(name, {added:file.status === 'added', bytes:Buffer.from(file.content)})
  }
  if (relative(project, await realpath(project))) throw invalid()
  const marker = await lstat(join(project,'.git'))
  if (!marker.isFile() && !marker.isDirectory()) throw invalid()
  const commit = await gitObject(project, ['rev-parse','--verify',baseCommit + '^{commit}'])
  if (commit.toString('ascii').trim() !== baseCommit) throw invalid()
  const originals = await baseFiles(project, baseCommit, [test,page])
  for (const [name, edit] of edits) if (edit.added === originals.has(name)) throw invalid()
  if (!edits.has(test) && !originals.has(test)) return

  async function load(name: string) {
    const file = originals.get(name)
    const limit = limits.get(name)!
    if (file && (!regular(file.mode) || !oid.test(file.oid) || !Number.isSafeInteger(file.size) ||
        file.size <= 0 || file.size > limit)) throw invalid()
    const edit = edits.get(name)
    if (edit) return decode(edit.bytes)
    if (!file) throw invalid()
    const bytes = await gitObject(project, ['cat-file','blob',file.oid], limit)
    const actual = createHash(file.oid.length === 40 ? 'sha1' : 'sha256')
      .update('blob ' + file.size + '\0').update(bytes).digest('hex')
    if (bytes.length !== file.size || actual !== file.oid) throw invalid()
    return decode(bytes)
  }
  const html = await load(page)
  const script = await load(test)
  // 测试按字面量提取第一个 script。不允许其它标签、额外脚本或空壳页面造成错测。
  const inline = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1]
  if (!inline?.trim() || Buffer.byteLength(inline) > 240 * 1024 ||
      html.match(/<\/?script\b/gi)?.length !== 2) throw invalid()
  return {html,script:script.replaceAll('\r\n','\n')}
}

export async function pageTestSource(project: string, snapshot: CandidateSnapshot) {
  // 底层 Git、编码或路径异常可能带入本机内容，只允许固定提示离开加载器。
  const inputs = await readInputs(project,snapshot).catch(() => {throw invalid()})
  if (!inputs) return
  if (digest(inputs.script) !== trusted) {
    throw httpError(409, '这份网页测试脚本的版本还不支持，暂时无法确认这两项操作。')
  }
  return inputs
}
