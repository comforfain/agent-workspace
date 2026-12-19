import {checkVersion, type LocalReport} from './local-checks.ts'

type Item = LocalReport['checks'][number]
export type FollowUpSource = {choice:string; snapshotHash:string; sourceTaskId?:string; applied?:boolean}
export type AppliedRepair = FollowUpSource & {applied:true; sourceTaskId:string; baseline:FollowUp}
export type CheckRef = Pick<Item,'id'|'label'|'file'> & {ambiguous?:true}
export type FollowUp = {
  choice:string
  snapshotHash:string
  version:number
  issues:CheckRef[]
  before?:Item['status'][]
  reviewCount:number
  incomplete:boolean
  python?:number
  progress?:true
  staleList?:true
}
export type FollowUpResult = {
  choice:string
  rows:{file:string; label:string; status:Item['status']; before?:Item['status']}[]
  reviewCount:number
  incomplete:boolean
  supplement?:string[]
}

export const checkKey = ({file,id}:Pick<Item,'id'|'file'>) => JSON.stringify([file,id])

// 文件和检查编号必须在前后两版都唯一。重复编号、改名或漏测都无法证明上次的问题已修好。
function uniqueChecks(checks:Item[]) {
  const entries = new Map<string,Item|undefined>()
  for (const item of checks) {
    const key = checkKey(item)
    entries.set(key,!item.file || !item.id || entries.has(key) ? undefined : item)
  }
  return entries
}

export function previousIssues(report:LocalReport):CheckRef[] {
  const index = uniqueChecks(report.checks)
  return report.checks.filter(c => c.status === 'fail' || c.unverified).map(item => ({
    file:item.file, id:item.id, label:item.label,
    ...(!index.get(checkKey(item)) && {ambiguous:true as const}),
  }))
}

export function compareIssues(issues:CheckRef[], current:LocalReport) {
  const index = uniqueChecks(current.checks)
  return issues.map(issue => {
    const found = !issue.ambiguous && index.get(checkKey(issue))
    const status:Item['status'] = !found || found.unverified && found.status !== 'fail' ? 'skip' : found.status
    return {...issue,status}
  })
}

export function matchesSource(data:FollowUp, source:FollowUpSource) {
  return !!data && data.version === checkVersion && data.snapshotHash === source.snapshotHash && data.choice === source.choice &&
    /^[AB]$/.test(data.choice) && /^[a-f0-9]{64}$/.test(data.snapshotHash) &&
    typeof data.incomplete === 'boolean' && Number.isSafeInteger(data.reviewCount) && data.reviewCount >= 0 &&
    (data.python === undefined || Number.isSafeInteger(data.python) && data.python > 0) &&
    (data.progress === undefined || data.progress === true) && (data.staleList === undefined || data.staleList === true) &&
    Array.isArray(data.issues) && data.issues.every(c => c && typeof c.file === 'string' && typeof c.id === 'string' &&
      typeof c.label === 'string' && (c.ambiguous === undefined || c.ambiguous === true)) &&
    new Set(data.issues.map(checkKey)).size === data.issues.length &&
    (source.applied ? Array.isArray(data.before) && data.before.length === data.issues.length &&
      data.before.every(s => ['pass','fail','skip'].includes(s)) : data.before === undefined)
}
