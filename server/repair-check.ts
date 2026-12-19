import type {FollowUp} from '../shared/follow-up.ts'
import type {CandidateSnapshot} from './competition-diff.ts'
import {combineKnown, inspectKnown, inspectResult} from './local-checks.ts'

export async function inspectWithHistory(project:string, snapshot:CandidateSnapshot, slot:string,
  baseline?:FollowUp, signal?:AbortSignal, refresh=false) {
  const report = await inspectResult(project,snapshot,slot,signal,{refresh})
  if (!baseline?.before || !baseline.issues.length) return report
  const checks = await inspectKnown(project,snapshot.baseCommit,baseline.issues,signal,snapshot)
  return combineKnown(report,checks)
}
