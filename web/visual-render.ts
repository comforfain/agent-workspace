import type { LayoutSample } from '../shared/layout'
import type { PreviewSource } from '../shared/preview'
import { sampleLayout } from './layout-measure'
import { staticPage } from './preview-document'

// 仅由工作台的离线浏览器加载。输入是 JSON 数据，不在宿主页面执行任何项目脚本。
const measure = document.body.hasAttribute('data-measure')
const input = document.getElementById('sources')!
const sources: PreviewSource[] = JSON.parse(input.textContent!)
const samples: LayoutSample[] = []
if (measure) {
  input.remove()
  document.currentScript?.remove()
}
const pages = sources.map(source => staticPage(source))
let loaded = 0
for (const [index, page] of pages.entries()) {
  const frame = document.createElement('iframe')
  // 和交互预览相同，只让宿主读取净化后的布局。子页面仍禁用脚本、表单提交和外部资源。
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.referrerPolicy = 'no-referrer'
  frame.addEventListener('load', () => {
    const body = frame.contentDocument?.body
    if (!body || !body.hasChildNodes() || !body.getBoundingClientRect().width) return
    if (measure) {
      samples[index] = sampleLayout(body.ownerDocument)
      if (++loaded === pages.length) {
        // 仅导出数字摘要，移除 srcdoc 和网页正文，避免原始材料出现在浏览器标准输出。
        const result = document.createElement('output')
        result.id = 'layout-samples'
        result.textContent = JSON.stringify(samples)
        document.body.replaceChildren(result)
      }
      return
    }
    // 画布最后一行只在所有版本都准备好时着色。服务端验证并裁掉这一行。
    if (++loaded === pages.length) document.getElementById('ready')!.style.backgroundColor = 'rgb(19, 151, 103)'
  }, {once: true})
  frame.srcdoc = page.srcDoc
  document.body.appendChild(frame)
}
