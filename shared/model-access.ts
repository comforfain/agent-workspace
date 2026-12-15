// 只沿着 CLI 的错误字段解包，不在助手回复、命令输出或任意诊断文本中搜索关键词。
// 不保留请求 ID、头信息等无关字段，避免把原始服务响应带入任务历史。
export function modelDenialEvidence(value: unknown, model: string): string | undefined {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(model)) return
  const sentence = "The '" + model + "' model is not supported when using Codex with a ChatGPT account."
  const evidence: {status?: 400; code?: string; subreason?: string} = {}
  for (let depth = 0; depth < 10; depth++) {
    if (typeof value === 'string') {
      if (value.length > 32_768) return
      const text = value.trim()
      if (text === sentence) return JSON.stringify({type:'error', ...evidence, message:sentence})
      if (!text.startsWith('{') && !text.startsWith('"')) return
      try { value = JSON.parse(text) } catch { return }
      continue
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const item = value as Record<string, unknown>
    if (item.type !== undefined && item.type !== 'error' && item.type !== 'turn.failed' &&
        item.type !== 'invalid_request_error') return
    if (item.kind !== undefined && item.kind !== 'error') return
    if (item.role !== undefined || item.item !== undefined || (item.model !== undefined && item.model !== model)) return
    for (const key of ['status', 'statusCode', 'status_code']) {
      if (item[key] === undefined) continue
      if (item[key] !== 400 && item[key] !== '400') return
      evidence.status = 400
    }
    if (item.code !== undefined) {
      if (item.code !== 'model_not_found') return
      evidence.code = item.code
    }
    if (item.subreason !== undefined) {
      if (item.subreason !== 'model_not_in_accessible_catalog') return
      evidence.subreason = item.subreason
    }
    value = item.error ?? item.message
  }
}

export function isModelDenied(value: unknown, model: string): boolean {
  return modelDenialEvidence(value, model) !== undefined
}

export function modelDeniedMessage(model: string): string {
  return '当前登录的 ChatGPT 账号用不了 ' + model + '。请换一个模型再开始。'
}
