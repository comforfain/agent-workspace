import { blockedPairModels, type PairRun, type WriterDraft } from '../shared/pair.ts'
import { modelDeniedMessage } from '../shared/model-access.ts'
import type { AgentBinding, AgentRegistry } from './agents.ts'
import { gitObject, type CandidateSnapshot } from './competition-diff.ts'
import { httpError } from './http-input.ts'
import { localFindings } from './local-checks.ts'
import { checkedChanges } from './pair-review.ts'
import { checkPreviewText } from './preview-materials.ts'
import { excludeProjectPath, sensitiveContents } from './project-scope.ts'

export function checkBindings(run: PairRun, ...bindings: (AgentBinding | null)[]) {
  for (const denied of blockedPairModels(run)) {
    if (denied.model && bindings.some(item => item?.agentId === denied.agentId && item?.model === denied.model)) {
      throw httpError(409, modelDeniedMessage(denied.model))
    }
  }
}

export function writerApproval(body: Record<string, unknown>, run: PairRun, agents: AgentRegistry) {
  const solo = run.mode === 'solo'
  const keys = ['runId', 'snapshotHash', 'writer', 'confirmWrite']
  if (!solo) keys.push('reviewer', 'confirmReview')
  if (typeof body.snapshotHash !== 'string' || !body.snapshotHash || !body.writer || body.confirmWrite !== true ||
      (!solo && (!body.reviewer || body.confirmReview !== true)) || Object.keys(body).some(k => !keys.includes(k))) {
    throw httpError(400, solo ? '请确认只让 A 在副本里接着修改一次。' : '请确认让 A 接着修改，再让 B 检查一次。')
  }
  const writer = agents.write(body.writer)
  const reviewer = solo ? null : agents.review(body.reviewer)
  checkBindings(run, writer, reviewer)
  return {writer, reviewer, snapshotHash: body.snapshotHash}
}

// 草稿归档只包含工作区文件。暂存区可能另有一版内容，不能把它当成已备份的那版。
export async function checkDraftIndex(cwd: string, base: string) {
  const staged = await gitObject(cwd, ['diff-index','--cached','--name-only','-z',base,'--'])
    .catch(() => { throw httpError(409, '无法核对 A 副本的暂存区，请先检查副本。') })
  if (staged.length) throw httpError(409, 'A 的副本里有已暂存的改动，请先核对。工作台没有改动文件。')
}

export async function writerDraft(run: PairRun, snapshot: CandidateSnapshot, project: string, roots: string[]): Promise<WriterDraft> {
  // 不把助手的错误信息或上一段会话重新拼进提示。修复时只沿用已经核对过的问题。
  const first = run.rounds[0]
  if (first) {
    const findings = first.review?.findings
    if (!Array.isArray(findings) || findings.length > 5 ||
        findings.some(item => !first.files.some(file => file.path === item?.file))) {
      throw httpError(409, '原来的检查意见和修改记录对不上，暂时不能接着改。')
    }
    for (const {file, problem, fix} of [...findings, ...localFindings(first.localReport!)]) {
      if (![file, problem, fix].every(text => typeof text === 'string' && text.trim())) {
        throw httpError(409, '原来的检查意见有缺失，请先核对。')
      }
      checkPreviewText([file, problem, fix].join('\n'), roots)
    }
  }
  if (snapshot.files.some(file => excludeProjectPath(file.path) || (file.content && sensitiveContents(file.content)))) {
    throw httpError(409, '这些改动里可能有私密信息或不适合备份的文件。请先检查 A 的副本。')
  }
  const files = snapshot.files.length
    ? await checkedChanges(snapshot, project, roots, new AbortController().signal) : []
  return {runId: run.id, snapshotHash: snapshot.hash, files}
}
