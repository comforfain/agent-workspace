import { crc32, inflateSync } from 'node:zlib'
import { visualSizes } from '../shared/visual.ts'

const maxVisualBytes = 4 * 1024 * 1024
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

// 拍摄时的整张画布和拆分后的每版都要核对数据块与行数，不能只验证 PNG 文件头。
export function visualPngRows(bytes: Buffer, width: number, height: number): Buffer | undefined {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 4 * 1024 * 1024 ||
    !Buffer.isBuffer(bytes) || bytes.length < 57 || bytes.length > Math.max(maxVisualBytes, width * height * 4 + 65536) ||
    !bytes.subarray(0, 8).equals(pngSignature) || bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('latin1', 12, 16) !== 'IHDR' || bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height ||
    bytes[24] !== 8 || ![2, 6].includes(bytes[25]) || bytes[26] || bytes[27] || bytes[28]) return undefined
  const blocks: Buffer[] = []
  const stride = 1 + width * (bytes[25] === 2 ? 3 : 4)
  for (let offset = 8, count = 0; offset + 12 <= bytes.length && count < 4096; count++) {
    const size = bytes.readUInt32BE(offset)
    const end = offset + 8 + size
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return undefined
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    if (type === 'IEND') {
      if (!blocks.length || size || end + 4 !== bytes.length) return undefined
      try {
        const rows = inflateSync(Buffer.concat(blocks), {maxOutputLength: stride * height})
        if (rows.length !== stride * height) return undefined
        for (let row = 0; row < rows.length; row += stride) if (rows[row] > 4) return undefined
        return rows
      } catch { return undefined }
    }
    if (type === 'IDAT') blocks.push(bytes.subarray(offset + 8, end))
    else if (offset !== 8 && !/^[a-z][A-Za-z]{3}$/.test(type)) return undefined
    offset = end + 4
  }
  return undefined
}

export function isVisualPng(bytes: Buffer, width: number, height: number) {
  return visualPngRows(bytes, width, height) !== undefined
}

export function isVisualCount(count: number): count is 2 | 3 {
  return count === 2 || count === 3
}

export function isVisualBatch(images: unknown): images is readonly Buffer[] {
  if (!Array.isArray(images) || !isVisualCount(images.length)) return false
  // 数组可能缺项，不能用跳过空槽的 every 代替逐项检查。
  for (const image of images) {
    if (!Buffer.isBuffer(image) || !image.length || image.length > maxVisualBytes) return false
  }
  return true
}

export function visualImages(images: readonly Buffer[]) {
  if (!isVisualBatch(images)) throw new Error('图片评审需要两张或三张不超过 4 MiB 的 PNG。')
  const copies = images.map(image => Buffer.from(image))
  if (!Object.values(visualSizes).some(({width, height}) => copies.every(image => isVisualPng(image, width, height)))) {
    throw new Error('评审图片必须是尺寸一致的手机或电脑网页截图。')
  }
  return copies
}
