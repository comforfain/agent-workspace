import type { Candidate, CandidateExecution, Competition } from '../server/competition-store.ts'
import { allowedPreviewPath } from './preview.ts'

const lateExit = 'Codex 已返回结果，但进程在 30 秒内未正常退出。'
const exitTimeouts = new Set([
  'Codex 运行超过 15 分钟',
  lateExit,
  'Codex 已退出，但标准输出未结束，无法确认结果完整。',
])

// 旧任务只解释当时记录的事实。既不追认旧执行成功，也不据此给新一轮授权。
export function noOutputAfterExit(execution?: CandidateExecution) {
  return execution?.status === 'failed' && execution.files.length === 0 &&
    (execution.error === lateExit || (execution.exitTimedOut && execution.error === noOutputMessage))
}

export const noOutputMessage = 'Codex 收尾超时，本机未发现本次执行留下的新改动。'

function hasCompletePatch(execution: CandidateExecution) {
  const names = new Set<string>()
  for (const {path, status, truncated, patch} of execution.files) {
    const key = path.normalize('NFC').toLowerCase()
    if (status !== 'added' || truncated || !allowedPreviewPath(path) || names.has(key)
      || !/\.(?:[jt]sx?|css)$/i.test(path) || /\.d\.ts$/i.test(path)
      || !patch.startsWith('--- /dev/null\n+++ b/' + path + '\n@@ ')) return false
    names.add(key)
  }
  return execution.files.some(file => file.path === 'Preview.tsx')
}

// 只识别拿到完整回合、但在退出阶段超时的情况。预览存在本身不能证明执行完成。
function timedOut(execution: CandidateExecution) {
  const {nativeSessionId, usage, summary, error} = execution
  return execution.status === 'failed' && execution.agentId === 'codex' && !execution.recoveredFrom &&
    !!execution.finishedAt && !!error && exitTimeouts.has(error) &&
    !!nativeSessionId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(nativeSessionId) && !!summary.trim() &&
    !!usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 &&
    Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0
}

function eligibleRound(record: Competition) {
  return !!record.finishedAt && record.handoffRevision === null && !record.acceptance && !record.history?.length &&
    !record.review && !record.merge && !!record.target?.branch && !!record.target.head
}

export function recoveryCandidate(record: Competition): Candidate | undefined {
  if (!eligibleRound(record) || record.status !== 'partial' || record.fusion || record.candidates.length !== 2) return
  let failed: Candidate | undefined
  for (const [i, candidate] of record.candidates.entries()) {
    const [execution] = candidate.executions
    if (candidate.kind !== 'implementation' || candidate.slot !== ['A', 'B'][i] || candidate.executions.length !== 1 ||
      !execution?.finishedAt || execution.slot !== candidate.slot || execution.recoveredFrom || !hasCompletePatch(execution)) return
    if (execution.status === 'succeeded' && !execution.error) continue
    if (failed || !timedOut(execution)) return
    failed = candidate
  }
  return failed
}

export function recoveryFusion(record: Competition): Candidate | undefined {
  const fusion = record.fusion
  if (!eligibleRound(record) || record.status !== 'succeeded' || record.candidates.length !== 3 ||
    fusion?.kind !== 'web' || fusion.slot !== 'C' || fusion.baseRunId !== null || fusion.suiteHash !== null ||
    fusion.checks || fusion.version || fusion.review || !timedOut(fusion)) return
  // 来源可以是复核或修复后的版本。具体执行及内容由服务端再与融合开始时的快照核对。
  for (const [i, slot] of (['A', 'B'] as const).entries()) {
    const source = record.candidates[i]
    const latest = source.executions.at(-1)
    if (source.kind !== 'implementation' || source.slot !== slot || latest?.slot !== slot ||
      latest.status !== 'succeeded' || !latest.finishedAt || latest.error ||
      !/^[0-9a-f]{64}$/.test(fusion.sourceHashes?.[slot])) return
  }
  const candidate = record.candidates[2]
  const [first] = candidate.executions
  if (candidate.kind !== 'fusion' || candidate.slot !== 'C' || candidate.path !== fusion.path ||
    candidate.branch !== fusion.branch || candidate.executions.length !== 1 || first.slot !== 'C' ||
    first.id !== fusion.id || first.startedAt !== fusion.startedAt || first.finishedAt !== fusion.finishedAt ||
    !timedOut(first) || !hasCompletePatch(first)) return
  return candidate
}
