import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentInfo } from '../shared/agents.ts'
import { loadComponent } from './render-component.ts'

const { RuntimeLine } = await loadComponent<typeof import('../web/panels.tsx')>('web/panels.tsx')
const codex: AgentInfo = {
  id: 'codex', name: 'Codex', installed: true, version: '1.2.3',
  capabilities: {
    readOnly: true, write: true, cancellation: true, resume: true, streaming: true,
    usage: true, imageInput: true, interactiveApproval: false,
  },
  defaultModel: { model: 'model-a', reasoningEffort: 'low' },
  models: [{ model: 'model-a', efforts: ['low'] }, { model: 'model-b', efforts: [] }],
}

function render(runtime: AgentInfo) {
  const html = renderToStaticMarkup(createElement(RuntimeLine, {runtime}))
  assert.match(html, /^<details\b(?![^>]*\bopen\b)[^>]*><summary\b/)
  const [summary, info] = html.split('</summary>')
  return {summary: summary.replace(/<[^>]+>/g, ''), info}
}

test('侧栏直接显示默认模型、档位和读写能力，展开才显示版本、目录和逐项能力', () => {
  const {summary, info} = render(codex)
  assert.match(summary, /Codex.*支持读写.*默认 model-a · low/)
  assert.doesNotMatch(summary, /1\.2\.3|目录|model-b|图片输入|交互审批/)
  assert.match(info, /CLI 版本.*1\.2\.3.*本机模型目录 · 2.*model-a.*model-b.*实际权限以账号为准/)
  assert.match(info, /图片输入<\/dt><dd>支持/)
  assert.match(info, /交互审批<\/dt><dd>不支持/)
})

test('仅检测的 Antigravity 不显示默认模型或可执行能力', () => {
  const {summary, info} = render({
    ...codex, id: 'antigravity', name: 'Antigravity', defaultModel: null, models: [],
    capabilities: {
      readOnly: false, write: false, cancellation: false, resume: false, streaming: false,
      usage: false, interactiveApproval: false,
    },
  })
  assert.match(summary, /Antigravity.*仅检测/)
  assert.match(info, /1\.2\.3.*仅检测安装版本，不参与会话或任务/)
  assert.doesNotMatch(summary + info, /CLI 默认|模型目录|引擎能力|支持读写/)
})

test('区分 CLI 默认、缺少目录、只读和检测失败，未安装时不误报引擎能力', () => {
  const fallback = render({...codex, defaultModel: null, models: []})
  assert.match(fallback.summary, /CLI 默认/)
  assert.match(fallback.info, /未读到模型目录/)
  const readOnly = render({...codex, capabilities: {...codex.capabilities, write: false}})
  assert.match(readOnly.summary, /只读/)
  assert.doesNotMatch(readOnly.info, /切换模型/)
  const missing = render({...codex, installed: false, version: null, detail: '无法完成版本检测'})
  assert.match(missing.summary, /未检测到/)
  assert.match(missing.info, /无法完成版本检测/)
  assert.doesNotMatch(missing.summary + missing.info, /支持读写|model-a|模型目录|引擎能力/)
})
