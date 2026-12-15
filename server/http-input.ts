export function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode })
}

export function inputString(body: unknown, name: string, maximum: number): string {
  const value = (body as Record<string, unknown> | null)?.[name]
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw httpError(400, `字段 ${name} 需要填写 1 至 ${maximum} 个字符。`)
  }
  return value.trim()
}
