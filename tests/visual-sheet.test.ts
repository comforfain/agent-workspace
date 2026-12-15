import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { visualPngRows } from '../server/visual-png.ts'
import { splitSheet } from '../server/visual-sheet.ts'
import { visualSizes } from '../shared/visual.ts'

const {width, height} = visualSizes.phone
const span = width * 3
const colors = [Buffer.from([246, 243, 235]), Buffer.from([255, 255, 255]), Buffer.from([25, 99, 133])]

function chunk(name: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(name), data])
  const size = Buffer.alloc(4), checksum = Buffer.alloc(4)
  size.writeUInt32BE(data.length)
  checksum.writeUInt32BE(crc32(body))
  return Buffer.concat([size, body, checksum])
}

function sheet(blank?: 'A' | 'B' | 'C', ready = true, count: 2 | 3 = 2) {
  const stride = span * count + 1
  const header = Buffer.alloc(13)
  header.writeUInt32BE(count * width)
  header.writeUInt32BE(height + 1, 4)
  header.set([8, 2], 8)
  const rows = Buffer.alloc(stride * (height + 1))
  // 前四行相同。第二、三、四行分别用 Sub、Up、Paeth，左右交界处也依赖左侧像素。
  for (const [i, color] of colors.slice(0, count).entries()) {
    const x = 1 + i * span
    rows.fill(color, x, x + span)
    const left = (channel: number) => i ? colors[i - 1][channel] : 0
    rows.set(color.map((v, c) => v - left(c)), stride + x)
    // Average 的预测值为上行像素和左侧像素的平均值。
    rows.set(color.map((v, c) => v - ((v + left(c)) >> 1)), 4 * stride + x)
  }
  rows[stride] = 1
  rows[2 * stride] = 2
  rows[3 * stride] = 4
  rows[4 * stride] = 3
  for (let y = 5; y < height; y++) rows.copy(rows, y * stride, 0, stride)
  for (let i = 0; i < count; i++) {
    const start = (5 + i) * stride + 1 + i * span
    if (blank !== 'ABC'[i]) rows.fill(31 + i * 18, start, start + span)
  }
  rows.fill(Buffer.from([19, 151, 103]), height * stride + 1)
  if (!ready) rows[rows.length - 1] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

for (const count of [2, 3] as const) test(count + ' 列按顺序还原五种 PNG 滤镜，裁掉就绪行并拒绝不完整标志', () => {
  const screens = splitSheet(sheet(undefined, true, count), 'phone', count)
  assert.equal(screens.length, count)
  for (const [i, png] of screens.entries()) {
    const rows = visualPngRows(png, width, height)
    assert.ok(rows)
    const expected = Buffer.alloc((span + 1) * height)
    for (let y = 0; y < height; y++) {
      const start = y * (span + 1) + 1
      expected.fill(y === 5 + i ? 31 + i * 18 : colors[i], start, start + span)
    }
    assert.ok(rows.equals(expected))
  }
  assert.throws(() => splitSheet(sheet(undefined, false, count), 'phone', count), /未能完整加载/)
})

test('即使就绪行完整，也要拦截单侧米色空白或纯白首屏', () => {
  for (const slot of ['A', 'B'] as const) assert.throws(() => splitSheet(sheet(slot), 'phone'), /纯色/)
})

test('三版必须各自有内容，不能只返回两版或把三版按两版解析', () => {
  for (const slot of ['A', 'B', 'C'] as const) assert.throws(() => splitSheet(sheet(slot, true, 3), 'phone', 3), /纯色/)
  assert.throws(() => splitSheet(sheet(), 'phone', 3), /尺寸/)
  assert.throws(() => splitSheet(sheet(undefined, true, 3), 'phone'), /尺寸/)
})
