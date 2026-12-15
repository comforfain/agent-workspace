import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelOption } from '../shared/agents.ts'
import { isModelId, isReasoningEffort } from './settings.ts'

const maxCacheBytes = 8 * 1024 * 1024
const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max']

function visibleModels(value: unknown): ModelOption[] {
  const models = (value as { models?: unknown } | null)?.models
  if (!Array.isArray(models)) return []
  const options = new Map<string, Set<string>>()
  for (const entry of models) {
    if (entry?.visibility !== 'list' || !isModelId(entry.slug)) continue
    const supported = options.get(entry.slug) ?? new Set<string>()
    options.set(entry.slug, supported)
    if (!Array.isArray(entry.supported_reasoning_levels)) continue
    for (const level of entry.supported_reasoning_levels) {
      const effort = level?.effort
      if (isReasoningEffort(effort) && effortOrder.includes(effort)) supported.add(effort)
    }
  }
  // 保留 CLI 模型展示顺序，仅返回模型 ID 和常规档位，避免把其余缓存字段暴露给页面。
  return Array.from(options, ([model, supported]) => ({ model, efforts: effortOrder.filter(e => supported.has(e)) }))
}

export async function readCodexCatalog(home = process.env.CODEX_HOME || join(homedir(), '.codex')): Promise<ModelOption[]> {
  try {
    const path = join(home, 'models_cache.json')
    const file = await lstat(path)
    if (!file.isFile() || file.size > maxCacheBytes || !file.size) return []
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      // CLI 可能正在刷新缓存。限定读取字节数，文件被替换或写入时留待下次读取。
      const stat = await handle.stat()
      if (!stat.isFile() || file.dev !== stat.dev || file.ino !== stat.ino || file.size !== stat.size) return []
      const buffer = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) return []
        offset += bytesRead
      }
      const after = await handle.stat()
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return []
      return visibleModels(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer)))
    } finally { await handle.close() }
  } catch {
    // 可选缓存缺失、不可访问或解析失败时，仍可使用原生默认配置。
    return []
  }
}
