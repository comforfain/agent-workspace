import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { httpError } from './http-input.ts'

const invalid = () => httpError(409, '没法完整还原原文件的换行，已停止操作。')
const limit = 8192
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

// 仅在 Git 的整批换行设置无法还原原文件时使用。每个原始字节占一位，
// 只标记要在 LF 前补 CR 的位置，不在提交说明中保存源码、文件名或路径。
export function endingMap(bytes: Buffer) {
  const mask = Buffer.alloc(Math.ceil(bytes.length / 8))
  let pos = 0
  for (let i = 0; i < bytes.length; i++, pos++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) {
      mask[pos >>> 3] |= 1 << (pos & 7)
      i++
    }
  }
  return deflateRawSync(mask.subarray(0, Math.ceil(pos / 8))).toString('base64url')
}

export function restoreEndings(base: Buffer, encoded: string) {
  const length = Math.ceil(base.length / 8)
  if (!encoded || !length || base.includes(0)) throw invalid()
  let mask: Buffer
  try { mask = inflateRawSync(Buffer.from(encoded, 'base64url'), {maxOutputLength: length}) }
  catch { throw invalid() }
  if (mask.length !== length) throw invalid()
  let count = 0
  for (let i = 0; i < mask.length * 8; i++) {
    if (mask[i >>> 3] & (1 << (i & 7))) {
      if (base[i] !== 10) throw invalid()
      count++
    }
  }
  if (!count || base.length + count > 16 * 1024 * 1024) throw invalid()
  const bytes = Buffer.alloc(base.length + count)
  let cursor = 0
  for (let i = 0; i < base.length; i++) {
    if (mask[i >>> 3] & (1 << (i & 7))) bytes[cursor++] = 13
    bytes[cursor++] = base[i]
  }
  return bytes
}

export function checkoutMarker(versions: string[][], masks: string[]) {
  const data = masks.join('.')
  if (data.length > limit) throw httpError(409, '这些文件的换行格式太复杂，无法保证撤销后完全一样。原项目没有改动。')
  return 'mixed:' + digest(Buffer.from(JSON.stringify(versions))) + ':' + data
}

export function readMasks(marker: string, count: number) {
  const masks = marker.split(':')[2]?.split('.')
  if (!/^mixed:[0-9a-f]{64}:[A-Za-z0-9_.-]{1,8192}$/.test(marker) ||
      !masks || masks.length !== count || !masks.some(Boolean)) throw invalid()
  return masks
}
