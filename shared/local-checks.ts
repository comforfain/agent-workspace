import type {TestInventory} from './test-inventory.ts'

export type LocalCheck = {
  id: string
  label: string
  status: 'pass' | 'fail' | 'skip'
  detail: string
  fix?: string
  unverified?: boolean
}
export interface LocalReport {
  version: number
  slot: string
  snapshotHash: string
  checkedAt: string
  checks: (LocalCheck & {file: string})[]
}

export const checkVersion = 1

export function validLocalReport(local: LocalReport, slot: string, hash: string): boolean {
  return !!hash && !!local && local.slot === slot && local.snapshotHash === hash && local.version === checkVersion &&
    typeof local.checkedAt === 'string' && Number.isFinite(Date.parse(local.checkedAt)) &&
    Array.isArray(local.checks) && local.checks.length > 0 &&
    local.checks.every(item => item && typeof item.id === 'string' && typeof item.file === 'string' &&
      typeof item.detail === 'string' && typeof item.label === 'string' &&
      (item.fix === undefined || typeof item.fix === 'string') && ['pass','fail','skip'].includes(item.status))
}
export type CheckSuggestion = {
  choice?: string
  headline: string
  detail: string
  tone: 'ok' | 'warn' | 'neutral'
}
export const hasFailures = (report: LocalReport) => report.checks.some(item => item.status === 'fail')
export const notVerified = (report: LocalReport) => hasFailures(report) ||
  report.checks.some(c => c.status === 'skip' && c.unverified)
export const functional = (check: LocalCheck) => check.id.startsWith('jobs-') || check.id === 'markdown-count'

// 不能用通过项总数给改动文件较多的一版加分。只有实际试过同样的功能才可推荐。
export function recommendChecks(reports: LocalReport[], review?: 'pass' | 'changes' | 'uncertain',
  inventory?: TestInventory): CheckSuggestion {
  const failed = reports.filter(hasFailures)
  if (review === 'changes' || review === 'uncertain') {
    return {headline: review === 'changes' ? '建议先解决 B 找到的问题' : 'B 还不能确定这版是否合适',
      detail: failed.length ? '本机也测出了问题。建议先修好，再试一次。' : '请先看 B 的意见，再决定要不要用这一版。', tone: 'warn'}
  }
  const relevant = new Set(reports.flatMap(r => r.checks.filter(functional).map(c => c.id)))
  const usable = reports.filter(report => !notVerified(report) && relevant.size > 0 &&
    report.version === checkVersion && report.checks.every(c => !functional(c) || c.status === 'pass') &&
    [...relevant].every(id => report.checks.some(c => c.id === id && c.status === 'pass')))
  if (reports.length && failed.length === reports.length) {
    return {headline: '建议先修好，再用到原项目', detail: reports.length === 1
      ? '这一版还有问题。展开下面的检查结果，可以看到哪里没通过。'
      : '两版都有没通过的地方，暂时不推荐其中任何一版。', tone: 'warn'}
  }
  // 缺文件与功能失败分开处理。没有测全时不替用户选版本，也不触发额外的 AI 修复。
  const incomplete = inventory && inventory.status !== 'complete'
  if (incomplete && !reports.some(notVerified)) {
    return {headline: inventory.status === 'missing' ? '有些测试文件没带进副本' : '没能核对全部测试文件',
      detail: usable.length && usable.length === reports.length
        ? '试过的操作都正常。还不能确定整个项目都正常。'
        : '目前的检查还不够，建议补测后再决定要不要用。',tone:'warn'}
  }
  if (!incomplete && usable.length === 1 && (reports.length === 1 || failed.length === reports.length - 1)) {
    const winner = usable[0]
    const extra = winner.checks.some(c => c.status === 'skip')
    return {choice: winner.slot, headline: '建议先试方案 ' + winner.slot,
      detail: '试过的功能都正常。' + (extra ? '还有没测到的地方。' : '') + '用的是示例数据，没有实际运行整个项目。', tone: 'ok'}
  }
  if (usable.length > 1 && usable.length === reports.length) {
    return {headline: '两版试过的操作都正常', detail: '这次没测出哪版更好。可以按你喜欢的样子选，没试过的功能还需要确认。', tone:'ok'}
  }
  if (failed.length) {
    return {headline: '方案 ' + failed.map(r => r.slot).join('、') + ' 还有问题',
      detail: '其他方案也没测全，暂时不能推荐。', tone:'warn'}
  }
  if (reports.some(notVerified)) {
    return {headline:'还有之前的问题没能核实', detail:'这次没测到之前检查过的操作，请先确认再使用。', tone:'warn'}
  }
  const any = reports.some(r => r.checks.some(c => c.status === 'pass'))
  return {headline: any ? '已检查文件，还不能确定功能都正常' : '这次没能自动验证功能',
    detail: relevant.size ? '有些操作没测到，建议先试试。' : '这类改动暂时只能检查文件。建议先试试功能，再决定要不要用。', tone:'neutral'}
}
