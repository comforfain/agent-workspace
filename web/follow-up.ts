import {compareIssues, matchesSource, type FollowUp, type FollowUpResult, type FollowUpSource} from '../shared/follow-up.ts'
import {validLocalReport} from '../shared/local-checks.ts'
import {validInventory, type VerdictInput} from './result-verdict.ts'

type Input = Pick<VerdictInput,'local'|'hash'|'slot'|'page'|'python'|'inventory'> & {
  source?:FollowUpSource
  baseline?:FollowUp
}

// 续改副本只有新 A，采用后从当前项目出发的修复可以另做 A、B 两版。
export function followUpResult({source,baseline,slot,local,hash,page,python,inventory}:Input):
    (FollowUpResult & {pending:boolean}) | undefined {
  if (!source || (slot !== 'A' && (slot !== 'B' || source.applied !== true))) return
  const choice = source.choice
  if (!baseline || !matchesSource(baseline,source) || !local ||
    !/^[a-f0-9]{64}$/.test(hash) || !validLocalReport(local,slot,hash)) {
    return {choice,rows:[],reviewCount:0,incomplete:true,pending:true}
  }
  // compareIssues 按原问题顺序返回结果，开始前的记录也按此顺序保存。
  const rows = compareIssues(baseline.issues,local).map((row,index) =>
    baseline.before ? {...row,before:baseline.before[index]} : row)
  let pending = baseline.incomplete || baseline.reviewCount > 0 || rows.some(row => row.status !== 'pass')
  const supplement:string[] = []
  const js = page?.status === 'done' && page.snapshotHash === hash ? page.report : undefined
  for (const key of ['progress','staleList'] as const) {
    if (!baseline[key]) continue
    const label = key === 'progress' ? '列表加载慢时显示任务进度' : '旧列表不会覆盖新结果'
    const result = js?.[key]
    if (result !== 'pass') pending = true
    const text = result === 'pass' ? '这次通过了。' : result === 'fail' ? '这次仍有问题。' : '这次还没核实。'
    supplement.push('上次网页补测没通过的「' + label + '」，' + text)
  }
  if (baseline.python) {
    pending = true
    const py = python?.status === 'done' && python.snapshotHash === hash && inventory?.status === 'missing' &&
      validInventory(inventory) && python.extra === inventory.missingCount ? python.report : undefined
    supplement.push('上次 Python 补测有 ' + baseline.python + ' 项没通过。' + (py
      ? '本轮共 ' + py.total + ' 项，' + py.failed + ' 项没通过，' + py.skipped + ' 项跳过。只有统计数字，无法逐项核对。'
      : '还没有这版可核对的补测结果。'))
  }
  return {choice,rows,reviewCount:baseline.reviewCount,incomplete:baseline.incomplete,supplement,pending}
}
