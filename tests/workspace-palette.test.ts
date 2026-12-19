import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'

const css = readFileSync(new URL('../web/workspace.css', import.meta.url), 'utf8')
const root = css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? ''
const palette = new Map(Array.from(root.matchAll(/--([\w-]+):\s*#([\da-f]{6});/gi),
  ([, name, hex]) => [name, hex] as const))

// 先把 sRGB 转为线性亮度，再比较前景和背景，避免只按色值的大小估算。
function luminance(name: string) {
  const hex = name === 'white' ? 'ffffff' : palette.get(name)
  assert.ok(hex, `找不到颜色 --${name}`)
  const [red, green, blue] = [0, 2, 4].map(offset => {
    const c = parseInt(hex.slice(offset, offset + 2), 16) / 255
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4
  })
  return .2126 * red + .7152 * green + .0722 * blue
}

function checkContrast(foreground: string, background: string, minimum: number) {
  const a = luminance(foreground)
  const b = luminance(background)
  const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
  assert.ok(ratio >= minimum, `${foreground} 与 ${background} 的对比度只有 ${ratio.toFixed(2)}，要求至少 ${minimum}`)
}

test('正文、辅助文字和操作文字在各类浅色背景上清晰可读', () => {
  for (const bg of ['white', 'paper', 'surface', 'hover', 'soft']) {
    for (const fg of ['ink', 'text', 'muted', 'action', 'action-hover']) checkContrast(fg, bg, 4.5)
    for (const fg of ['focus', 'icon']) checkContrast(fg, bg, 3)
  }
})

test('侧栏、主按钮和悬停状态的白字保持足够对比度', () => {
  for (const bg of ['navy', 'action', 'action-hover']) checkContrast('white', bg, 4.5)
})
