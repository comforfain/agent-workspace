import type {CompetitionFile} from '../server/competition-diff'

export type ChangedFile = Pick<CompetitionFile,'path'|'status'> & Partial<Pick<CompetitionFile,'patch'|'truncated'>>
export const fileKinds = {added:'新增', modified:'修改', deleted:'删除', typechanged:'类型改变'}
const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

// 技术详情和改动对照共用行分类。文件头不计入行数，正文里的 +++ 和 --- 仍是真实改动。
export function parsePatch(patch:string) {
  let inHunk = false
  let added = 0
  let removed = 0
  const lines = patch.split('\n').map(text => {
    let kind = ''
    if (range.test(text)) {
      inHunk = true
      kind = 'diff-range'
    } else if (inHunk && text.startsWith('+')) {
      added++
      kind = 'diff-insert'
    } else if (inHunk && text.startsWith('-')) {
      removed++
      kind = 'diff-remove'
    } else if (!inHunk) kind = 'diff-meta'
    return {text,kind}
  })
  return {lines,added,removed,inHunk}
}

export type TextPart = {line:number; lines:string[]; noNewline?:boolean}
type Block = {before:TextPart; after:TextPart}
type FileChanges = {blocks:Block[]; reason?:string}
const reasons = new Map([
  ['二进制或非 UTF-8 文件，仅展示路径。','这是图片等二进制文件，或使用了其他文字编码，无法逐行对照。'],
  ['链接、目录、硬链接或其他特殊文件，仅展示路径。','这是一项链接、目录或其他特殊文件，只记录了路径。'],
  ['空文件。','这是一个空文件，没有文字可对照。'],
  ['文本内容相同，文件的换行符发生了变化。','文字相同，换行方式发生了变化。'],
  ['磁盘内容与基准相同，请检查文件模式或暂存区。','文件内容与任务基准相同。可在项目中检查文件属性或暂存区。'],
])

// 每段只呈现实际增删的行。前后行号分别推进，遇到未变的行就分段，不拼成一份从未保存过的全文。
export function fileChanges({patch,truncated,status}:ChangedFile):FileChanges {
  if (truncated) return {blocks:[], reason:'改动超出预览上限，记录不完整。请在项目副本中核对文件。'}
  const unavailable = {blocks:[], reason:'没有完整的文字改动记录。请在项目副本中核对文件。'}
  if (!patch || typeof patch !== 'string') return unavailable
  const reason = reasons.get(patch)
  if (reason) return {blocks:[],reason}
  const {lines,added,removed} = parsePatch(patch)
  if ((!added && !removed) || status === 'typechanged') return unavailable
  const header = lines[0].text.startsWith('--- ') && lines[1]?.text.startsWith('+++ ') ? 2 : 0
  if (lines[header]?.kind !== 'diff-range') return unavailable
  const blocks:Block[] = []
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0
  let block:Block | undefined
  let lastPart:TextPart | undefined
  for (let i = header; i < lines.length; i++) {
    const {text,kind} = lines[i]
    if (kind === 'diff-range') {
      if (oldLeft || newLeft) return unavailable
      const [,oldStart,oldCount='1',newStart,newCount='1'] = range.exec(text)!
      if (Number(oldStart) < oldLine || Number(newStart) < newLine) return unavailable
      oldLine = Number(oldStart)
      newLine = Number(newStart)
      oldLeft = Number(oldCount)
      newLeft = Number(newCount)
      if (![oldLine+oldLeft,newLine+newLeft].every(Number.isSafeInteger) ||
          (!oldLeft && !newLeft) || (status === 'added' && oldLeft) || (status === 'deleted' && newLeft) ||
          (!oldLine && oldLeft) || (!newLine && newLeft)) return unavailable
      block = undefined
      lastPart = undefined
    } else if (kind === 'diff-insert' || kind === 'diff-remove') {
      if (!block) {
        block = {before:{line:oldLine,lines:[]},after:{line:newLine,lines:[]}}
        blocks.push(block)
      }
      if (kind === 'diff-remove') {
        lastPart = block.before
        oldLine++
        oldLeft--
      } else {
        lastPart = block.after
        newLine++
        newLeft--
      }
      lastPart.lines.push(text.slice(1))
    } else if (text.startsWith(' ')) {
      block = undefined
      lastPart = undefined
      oldLine++
      newLine++
      oldLeft--
      newLeft--
    } else if (text === '\\ No newline at end of file') {
      if (lastPart) lastPart.noNewline = true
    } else if (text || i !== lines.length-1) return unavailable
    if (oldLeft < 0 || newLeft < 0) return unavailable
  }
  return oldLeft || newLeft ? unavailable : {blocks}
}
