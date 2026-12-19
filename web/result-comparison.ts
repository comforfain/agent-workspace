import {functional, type LocalReport} from '../shared/local-checks.ts'
import type {TestInventory} from '../shared/test-inventory.ts'
import {validInventory, validLocalReport} from './result-verdict.ts'

export type CompareInput = {
  slot:string
  hash:string
  fresh?:LocalReport
  previous?:LocalReport
  error?:string
  waiting?:boolean
  checking?:boolean
  inventory?:TestInventory
  hasSupplement?:boolean
  historyGap?:boolean
  trial?:'ok'|'issue'
  assistantIssue?:boolean
  preview?:'issue'|'mismatch'
}

type Row = {slot:string; source:string; summary:string; tone:'ok'|'warn'|'neutral'}
type Comparison = {headline:string; detail:string; suggested?:string; purpose?:'check'|'retry'|'try'; rows:Row[]}

function inspect(input:CompareInput) {
  const {slot, hash, fresh, previous, checking, waiting, error, inventory} = input
  const matches = (report:LocalReport) => validLocalReport(report, slot, hash)
  // 新一轮失败、尚在进行或版本不符时，不拿旧报告补位。
  const invalid = !!error || !!fresh && !matches(fresh)
  const report = checking || waiting || invalid ? undefined : fresh ?? (previous && matches(previous) ? previous : undefined)
  const checks = report?.checks ?? []
  const failure = checks.find(check => check.status === 'fail')
  const skipped = checks.find(check => check.status === 'skip' || check.unverified)
  const operations = checks.filter(functional).map(check => check.id).sort()
  const extra = input.hasSupplement || operations.some(id => id.startsWith('jobs-'))
  const complete = inventory?.status === 'complete' && validInventory(inventory)
  const source = checking ? '正在验收' : waiting ? '上一版完成后开始'
    : invalid ? '验收未完成' : fresh ? '本次验收' : report ? '上次检查' : '还没验收'
  // 手动反馈只影响风险提示，不改自动检查的内容，也不能替代验收。
  const row = (summary:string, tone:Row['tone'] = 'neutral'):Row =>
    ({slot,source,summary,tone:input.trial === 'issue' || input.preview || input.assistantIssue ? 'warn' : tone})
  function describe():Row {
    if (checking) return row('正在核对这版文件')
    if (waiting) return row('等待验收')
    if (invalid) return row('请重新验收','warn')
    if (!report) return row('还没有检查结果')
    if (failure) return row('「' + failure.label + '」没通过','warn')
    if (input.historyGap) return row('上次的问题这次没测到','warn')
    if (skipped) return row('「' + skipped.label + '」没测到')
    if (!operations.length) return row('只检查了文件')
    if (!fresh) return row('当时试过的操作都正常')
    if (!complete) return row('还要核对测试文件')
    if (extra) return row('还要看补测记录')
    return row('试过的操作都正常','ok')
  }
  return {slot, fresh, checking, waiting, invalid, failure, skipped, operations, extra, complete, row:describe()}
}

// 预览不应继续突出已经遇到问题的版本。手动反馈有自己的入口，不能用自动检查冒充。
export function previewCautions(inputs:CompareInput[]):string[] {
  return inputs.flatMap(item => {
    const lane = inspect({...item, trial:undefined})
    return lane.checking || lane.waiting || lane.row.tone === 'warn' ? [item.slot] : []
  })
}

export function compareResults(input:CompareInput[]):Comparison {
  const lanes = input.map(inspect)
  const rows = lanes.map(lane => lane.row)
  const note = (headline:string, detail:string, suggested?:string, purpose?:Comparison['purpose']):Comparison =>
    ({headline, detail, rows, ...(suggested && {suggested, purpose})})
  const [a,b] = lanes
  if (lanes.length !== 2 || a.slot === b.slot) return note('暂时没法对比两版', '请重新打开任务核对方案。')
  const running = lanes.find(lane => lane.checking)
  if (running) return note('正在验收方案 ' + running.slot, '等这次检查完成后再对比。')
  if (lanes.some(lane => lane.waiting)) return note('等待验收', '等这次检查完成后再对比。')
  const errors = lanes.filter(lane => lane.invalid)
  if (errors.length > 1) return note('两版都没能完成验收', '选一版查看原因，处理后再验收。')
  if (errors.length) return note('请重新验收方案 ' + errors[0].slot, '先查看原因，解决后再比较两版。', errors[0].slot, 'retry')
  if (input.some(item => item.preview === 'mismatch')) {
    return note('网页检查和当前版本对不上','请刷新预览，重新检查网页操作后再比较。')
  }
  const affected = input.filter(item => item.preview === 'issue')
  if (affected.length) return note(affected.length === 2 ? '两版的网页操作都需要再试' : '方案 ' + affected[0].slot + ' 的网页操作需要再试',
    '先看网页检查记录，亲自试试有疑问的操作。')
  const issues = input.filter(item => item.trial === 'issue')
  if (issues.length) {
    const headline = issues.length === 2 ? '试用两版时都发现了问题' : '试用方案 ' + issues[0].slot + ' 时发现了问题'
    return note(headline, '选中有问题的方案，写下具体情况，修好后再试。')
  }
  const reported = input.filter(item => item.assistantIssue)
  if (reported.length) return note(reported.length === 2 ? '两版的助手都提到有检查没通过'
    : '方案 ' + reported[0].slot + ' 的助手提到有检查没通过', '展开助手说明，先核对具体问题。本机检查可能没测到同一项。')
  const gaps = input.filter(item => item.historyGap)
  if (gaps.length && !!a.fresh === !!b.fresh) {
    return note(gaps.length === 2 ? '两版都有旧问题待核实' : '方案 ' + gaps[0].slot + ' 还有旧问题待核实',
      '请先试一下上次出问题的操作，再比较两版。')
  }
  if (!a.fresh && !b.fresh) return note('两版都已准备好', '可以一起验收，也可以先看其中一版。')
  const next = lanes.find(lane => !lane.fresh)
  if (next) return note('下一步，验收方案 ' + next.slot, '两版都要有本次验收的结果，才能公平比较。', next.slot, 'check')

  const failed = lanes.find(lane => lane.failure)
  if (a.failure && b.failure) return note('两版都有问题', '选一版查看没通过的地方，先修好再试。')
  const issue = failed ? '方案 ' + failed.slot + ' 的' + failed.row.summary : undefined
  if (!a.complete || !b.complete) return note(issue ?? '先核对两版的测试文件', '测试文件还没核对齐，先分别查看两版的检查详情。')
  if (a.extra || b.extra) return note(issue ?? '还需要看单独的检查', '请分别查看两版的补测或网页脚本记录，这里只比较本机检查。')
  if (a.skipped || b.skipped) return note(issue ?? '还有没测到的地方', '展开检查详情，亲自试一下没测到的操作。')
  if (!a.operations.length && !b.operations.length) {
    return note(issue ?? '还没试过实际功能', '目前只查了文件，请用两版分别试试你最常用的操作。')
  }
  // 同一功能在多份文件上可能有多条结果。逐项核对范围，不按文件数或通过数排名。
  if (a.operations.length !== b.operations.length || a.operations.some((id,i) => id !== b.operations[i])) {
    return note(issue ?? '两版试过的功能不一样', '先用相同的操作试试两版，再决定喜欢哪一版。')
  }
  if (failed) {
    const first = failed === a ? b : a
    return note('建议先试方案 ' + first.slot,
      '两版试了相同的功能。' + first.slot + ' 试过的操作都正常，' + issue + '。', first.slot, 'try')
  }
  return note('两版试过的功能都正常', '这次没测出差别，可以按哪版用起来更顺手来选。')
}
