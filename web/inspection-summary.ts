import {functional, validLocalReport, type LocalReport} from '../shared/local-checks.ts'
import {checkKey, compareIssues, previousIssues} from '../shared/follow-up.ts'

type Check = LocalReport['checks'][number]
// 未核实不能算通过，明确失败的记录仍保留失败。
export const checkStatus = (check: Pick<Check,'status'|'unverified'>) =>
  check.unverified && check.status !== 'fail' ? 'skip' : check.status

// 旧记录可能同时标为通过和未核实，明细里的成功描述也不能当成这次的结果。
export const checkDetail = (check: Pick<Check,'status'|'unverified'|'detail'>) =>
  check.unverified && check.status === 'pass' ? '这项结果还没核实，请手动试一下。' : check.detail

// 进度和摘要只引用检查短名称，不带出文件路径或原始输出。
export function shortCheckName(check: Pick<Check,'label'>) {
  const name = check.label.trim()
  return /^[\p{L}\p{N} ]{1,24}$/u.test(name) ? name : undefined
}

type InspectionHistory = {
  previous?: LocalReport
  gap?: string
  fixed?: Set<string>
}

// 只有同一方案、文件和检查编号能证明旧问题已经复测。缺项时保留疑问，不用其他通过项替代。
export function inspectionHistory(report?:LocalReport, prior?:LocalReport[]):InspectionHistory {
  if (!prior?.length || !report || !validLocalReport(report,report.slot,report.snapshotHash)) return {}
  const previous = prior?.find(item => item && item.snapshotHash !== report.snapshotHash &&
    validLocalReport(item,report.slot,item.snapshotHash))
  if (!previous) return {}
  const history = compareIssues(previousIssues(previous),report)
  const missing = history.find(item => item.status === 'skip')
  if (missing) return {previous,gap:shortCheckName(missing) ?? '未核实的检查项'}
  return {previous,fixed:new Set(history.filter(item => item.status === 'pass').map(checkKey))}
}

export function inspectionFocus(report:LocalReport, prior?:LocalReport[]): {
  previous?:LocalReport; gap?:string; example?:{name:string; detail:string; retested:boolean}
} {
  if (!validLocalReport(report,report.slot,report.snapshotHash)) return {}
  const {previous,gap,fixed} = inspectionHistory(report,prior)
  if (gap) return {previous,gap}
  if (report.checks.some(item => checkStatus(item) !== 'pass')) return {previous}

  // 只摘取本机功能检查里的短句。文件检查、代码、路径和日志仍在完整报告中查看。
  const examples = report.checks.filter(item => functional(item) && shortCheckName(item) &&
    /^[\p{Script=Han}\d ，、]{6,72}。$/u.test(item.detail))
  const retested = fixed?.size ? examples.find(item => fixed.has(checkKey(item))) : undefined
  // 多个示例都通过时，优先说明能影响用户操作的表现，再考虑列表能否显示。
  const item = retested ?? examples.find(item => item.id !== 'jobs-list') ?? examples[0]
  if (!item) return {previous}
  return {previous,example:{name:item.label.trim(),detail:item.detail,retested:!!retested}}
}

export function operationSummary(report: LocalReport): string | undefined {
  if (!report || !validLocalReport(report,report.slot,report.snapshotHash)) return
  const operations = new Map<string,Check['status']>()
  for (const check of report.checks) {
    if (!functional(check)) continue
    const name = shortCheckName(check)
    if (!name) return
    const before = operations.get(name)
    const result = checkStatus(check)
    if (!before || before === 'pass' || result === 'fail') operations.set(name,result)
  }
  if (!operations.size) return
  const groups: Record<Check['status'],string[]> = {fail:[],skip:[],pass:[]}
  for (const [name,result] of operations) groups[result].push(name)
  const words = {fail:'没通过',skip:'没测到',pass:'通过'}
  const shown: string[] = [], rest: string[] = []
  let remaining = 3
  for (const result of ['fail','skip','pass'] as const) {
    const names = groups[result].slice(0,remaining)
    const omitted = groups[result].length - names.length
    if (names.length) shown.push(names.join('、') + words[result])
    if (omitted) rest.push(omitted + ' 项' + words[result])
    remaining -= names.length
  }
  return shown.join('，') + '。' + (rest.length ? '另有 ' + rest.join('、') + '。' : '')
}

export function inspectionSummary(report: LocalReport, previous?: LocalReport): {summary: string; followUp?: string} {
  const counts = {fail: 0, skip: 0, pass: 0}
  let tried = false
  for (const check of report.checks) {
    const result = checkStatus(check)
    counts[result]++
    if (result !== 'skip' && functional(check)) tried = true
  }
  const totals = [
    counts.fail && counts.fail + ' 项没通过',
    counts.skip && counts.skip + ' 项没测到',
    counts.pass && counts.pass + ' 项通过',
  ].filter(Boolean).join('，')
  const scope = tried ? '用示例试过部分功能。' : counts.pass || counts.fail ? '只检查了文件。' : '没有完成检查。'
  const summary = totals ? totals + '。' + scope : '没有检查记录。'
  const issues = previous && previousIssues(previous)
  if (!previous || !issues?.length) return {summary}
  const results = {pass: 0, fail: 0, skip: 0}
  for (const item of compareIssues(issues,report)) results[item.status]++
  const label = previous.checks.some(issue => issue.unverified) ? '上次的 ' + issues.length + ' 项问题' : '上次没通过的 ' + issues.length + ' 项'
  const changes = [
    results.pass && results.pass + ' 项通过',
    results.fail && results.fail + ' 项仍有问题',
    results.skip && results.skip + ' 项没测到',
  ].filter(Boolean).join('，')
  return {summary, followUp: label + '，这次有 ' + changes + '。'}
}
