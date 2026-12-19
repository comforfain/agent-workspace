export type TrialNote = {outcome:'ok'} | {outcome:'issue'; detail:string}
export const trialDetailLimit = 500
export type TrialPersistence = 'saved'|'restored'|'unavailable'|'clear-failed'|'invalid'
export type TrialDraft = {note?:TrialNote; persistence?:TrialPersistence}

// version 是完整的 reviewKey。每个版本单独存一条，另一版更新、失败或改序都不影响这一版。
function draftId(projectId:string | undefined, version:string) {
  return 'agent-workspace.trial.v1.' + JSON.stringify([projectId,version])
}

function validNote(value:unknown):value is TrialNote {
  if (!value || typeof value !== 'object' || !('outcome' in value)) return false
  if (value.outcome === 'ok') return Object.keys(value).length === 1
  return value.outcome === 'issue' && Object.keys(value).length === 2 && 'detail' in value &&
    typeof value.detail === 'string' && value.detail.length <= trialDetailLimit && !value.detail.includes('\0')
}

export function readTrialDraft(projectId:string | undefined, version:string):TrialDraft {
  const id = draftId(projectId,version)
  let raw:string | null
  try { raw = sessionStorage.getItem(id) }
  catch { return {persistence:'unavailable'} }
  if (raw == null) return {}
  // 只接受当前版本的试用感受，不从浏览器恢复验收结论、选版或写入权限。
  try {
    if (raw.length <= 8192) {
      const saved = JSON.parse(raw)
      if (saved?.id === id && validNote(saved.note)) return {note:saved.note,persistence:'restored'}
    }
  } catch { /* 旧内容损坏时保持可编辑。 */ }
  return {persistence:'invalid'}
}

export function saveTrialDraft(projectId:string | undefined, version:string, note?:TrialNote):TrialDraft {
  const id = draftId(projectId,version)
  if (!note) {
    try { sessionStorage.removeItem(id); return {} }
    catch { return {persistence:'clear-failed'} }
  }
  if (!validNote(note)) return {persistence:'invalid'}
  try {
    sessionStorage.setItem(id, JSON.stringify({id,note}))
    return {note,persistence:'saved'}
  } catch {
    // 空间不足时不要让旧文字在刷新后冒充刚才的反馈。
    try { sessionStorage.removeItem(id) } catch { /* 浏览器也可能禁止访问存储。 */ }
    return {note,persistence:'unavailable'}
  }
}
