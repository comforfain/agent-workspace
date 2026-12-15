import { crc32, deflateSync } from 'node:zlib'
import { visualSizes, type VisualSize } from '../shared/visual.ts'
import { httpError } from './http-input.ts'
import { isVisualCount, visualPngRows } from './visual-png.ts'

function chunk(name: string, data: Buffer) {
  const buffer = Buffer.alloc(12 + data.length)
  buffer.writeUInt32BE(data.length)
  buffer.write(name, 4, 4, 'ascii')
  data.copy(buffer, 8)
  buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4)
  return buffer
}

function paeth(left: number, above: number, diagonal: number) {
  const l = Math.abs(above - diagonal)
  const a = Math.abs(left - diagonal)
  const d = Math.abs(left + above - 2 * diagonal)
  return l <= a && l <= d ? left : a <= d ? above : diagonal
}

// Chromium 输出的 PNG 行可能使用左侧或上一行像素预测值。先还原原始像素再分割，
// 新 PNG 不携带任何源文件元数据、浏览器路径或就绪标记。
export function splitSheet(bytes: Buffer, size: VisualSize, count: 2 | 3 = 2) {
  const {width, height} = visualSizes[size]
  const rows = isVisualCount(count) && visualPngRows(bytes, width * count, height + 1)
  if (!rows) throw httpError(409, '浏览器未生成指定尺寸的截图，请重新准备。')
  const channels = bytes[25] === 2 ? 3 : 4
  const span = width * channels
  const stride = count * span + 1
  const screens = Array.from({length: count}, () => Buffer.alloc(height * (span + 1)))
  const hasContent = screens.map(() => false)
  for (let y = 0; y <= height; y++) {
    const pos = y * stride
    const filter = rows[pos]
    for (let i = pos + 1; filter && i < pos + stride; i++) {
      const left = i > pos + channels ? rows[i - channels] : 0
      const above = y ? rows[i - stride] : 0
      const diagonal = y && i > pos + channels ? rows[i - stride - channels] : 0
      rows[i] += filter === 1 ? left : filter === 2 ? above : filter === 3
        ? (left + above) >> 1 : paeth(left, above, diagonal)
    }
    if (y === height) {
      for (let x = pos + 1; x < pos + stride; x += channels) {
        if (rows[x] !== 19 || rows[x + 1] !== 151 || rows[x + 2] !== 103) {
          throw httpError(409, '首屏未能完整加载，已停止截图。请先核对各版预览。')
        }
      }
      break
    }
    for (const [side, target] of screens.entries()) {
      const start = pos + 1 + side * span
      rows.copy(target, y * (span + 1) + 1, start, start + span)
      // 外层就绪行无法证明各版都已绘制。分别核对解码后的 RGB，忽略滤镜字节和透明度。
      if (!hasContent[side]) {
        for (let x = start; x < start + span; x += channels) {
          if (rows[x] !== target[1] || rows[x + 1] !== target[2] || rows[x + 2] !== target[3]) {
            hasContent[side] = true
            break
          }
        }
      }
    }
  }
  if (!hasContent.every(Boolean)) {
    throw httpError(409, '有一版首屏只有纯色，已停止截图。请检查页面后重新准备。')
  }
  const header = Buffer.from(bytes.subarray(16, 29))
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  return screens.map(pixels => Buffer.concat([bytes.subarray(0, 8), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, {level: 3})), chunk('IEND', Buffer.alloc(0))]))
}
