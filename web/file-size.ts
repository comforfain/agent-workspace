import type {FileSize} from '../shared/project-copies'

const integer = new Intl.NumberFormat('zh-CN')
const decimals = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2})

export function bytesLabel(bytes:number) {
  const units = ['字节','KB','MB','GB','TB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length-1) { bytes /= 1024; unit++ }
  return decimals.format(bytes) + ' ' + units[unit]
}

export function sizeLabel({bytes,files,partial}:FileSize) {
  return (partial ? '部分统计 · ' : '') + bytesLabel(bytes) + ' · ' + integer.format(files) + ' 个文件'
}
