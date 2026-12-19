import {checkVersion, validLocalReport, type LocalReport} from '../shared/local-checks.ts'
import {checkKey, previousIssues, type FollowUp} from '../shared/follow-up.ts'
import type {CandidateSnapshot} from './competition-diff.ts'
import type {resolveContinuation} from './continue-result.ts'
import {rechecked} from './local-checks.ts'
import {inspectWithHistory} from './repair-check.ts'
import type {TestOptions} from './project-test-plan.ts'
import {previousTests} from './follow-up-tests.ts'

type Source = Pick<NonNullable<ReturnType<typeof resolveContinuation>>, 'project'|'target'|'identity'|'baseline'>

// 失败项必须来自持锁核对过的同一份快照。存检查标识，不复制原任务代码、助手原文或测试输出。
export async function collectFollowUp(options:TestOptions, source:Source, seed:CandidateSnapshot, signal:AbortSignal):Promise<FollowUp> {
  const {target,project,identity:{choice}} = source
  const {taskId:id,snapshotHash} = target
  const data:FollowUp = {choice,snapshotHash,version:checkVersion,issues:[],reviewCount:0,incomplete:false}
  if (seed.hash !== snapshotHash || !['A','B'].includes(choice)) return {...data,incomplete:true}
  let saved:LocalReport | undefined
  // 上一版也可能是修复任务。漏改的文件不在它的差异中，不能因此漏掉仍未解决的问题。
  let report = await inspectWithHistory(project,seed,choice,source.baseline,signal)
  if (target.mode === 'pair') {
    const run = options.getPair(id)
    const latest = run?.rounds.at(-1)
    if (run?.id !== target.executionId || latest?.snapshotHash !== snapshotHash) return {...data,incomplete:true}
    if (latest.review?.verdict === 'changes') data.reviewCount = latest.review.findings.length
    if (latest.review?.verdict === 'uncertain') data.incomplete = true
    if (latest.localReport && validLocalReport(latest.localReport,choice,snapshotHash)) saved = latest.localReport
    else data.incomplete = true
  } else {
    // 手动对比的首版和修复版各有快照，恢复与预览页相同的未核实项目。
    const original = options.store.competitions.originalSnapshot(id,target.candidateId)
    if (original) report = rechecked(report,await inspectWithHistory(project,original,choice,source.baseline,signal))
  }
  const issues = new Map(previousIssues(report).map(item => [checkKey(item),item]))
  // 本次没能重现的旧失败仍需复核。第一轮即便通过，最后一轮也要再次对照。
  if (saved) for (const issue of previousIssues(saved)) {
    if (issue.ambiguous || !issues.has(checkKey(issue))) issues.set(checkKey(issue),issue)
  }
  data.issues = [...issues.values()]
  if (report.checks.every(item => item.status === 'skip' && !item.unverified)) data.incomplete = true
  const tests = await previousTests(options,{id,slot:choice,snapshotHash})
  signal.throwIfAborted()
  return {...data,...tests}
}
