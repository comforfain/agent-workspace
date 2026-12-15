import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodexModel } from './native.ts'

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(value)
}

export function isReasoningEffort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
}

export async function readCodexModel(dataDir: string): Promise<CodexModel | undefined> {
  const path = join(dataDir, 'codex-model.json')
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error(`请检查 ${path} 的 JSON 语法。`)
  }
  if (value === null) return undefined
  if (!value || typeof value !== 'object') throw new Error(`请在 ${path} 中填写模型配置对象或 null。`)
  const { model, reasoningEffort } = value as Record<string, unknown>
  if (!isModelId(model)) {
    throw new Error(`${path} 中的 model 必须是有效的模型 ID。`)
  }
  if (reasoningEffort === undefined) return { model }
  if (!isReasoningEffort(reasoningEffort)) {
    throw new Error(`${path} 中的 reasoningEffort 必须是 Codex 支持的推理档位名称。`)
  }
  return { model, reasoningEffort }
}
