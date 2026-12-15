import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { manualTask } from '../web/manual-task.ts'
import { loadComponent } from './render-component.ts'

const { CreateTask } = await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')

function render(draft: Record<string, string | undefined>, initialGoal?: string) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: {
    getItem(key: string) {
      assert.ok(key.startsWith('agent-workspace.task.demo.'))
      return draft[key.split('.').at(-1)!] ?? null
    },
  }})
  try {
    return renderToStaticMarkup(createElement(CreateTask, {
      project: {id: 'demo', name: '示例', path: 'demo'}, path: '/projects/demo/tasks', initialGoal,
      onCreated: () => assert.fail('读取草稿不能创建任务'),
    }))
  } finally {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
}

test('手动协作只写一句需求，本机补全标题和核对要求，创建时不含执行授权', () => {
  const goal = '  整理阅读记录。保留所有原始数据。\n分组展示。'
  const {payload, error} = manualTask(goal, '', ' ')
  assert.equal(error, '')
  assert.deepEqual(Object.keys(payload).sort(), ['acceptance', 'goal', 'title'])
  assert.equal(payload.title, '整理阅读记录')
  assert.equal(payload.goal, goal)
  assert.match(payload.acceptance, /验证步骤/)
  const html = render({goal})
  assert.match(html, /整理阅读记录。保留所有原始数据。[^]*value="整理阅读记录"[^]*验证步骤/)
  assert.match(html, /不会调用模型.*选好模型并确认后.*修改副本.*使用你的账号额度/)
  assert.match(html, /正在检查项目文件[^]*<button type="submit"[^>]*disabled/)
  assert.match(html, /<details[^>]*><summary>[^<]*预览.*加入可操作的预览.*加入外观预览/)
})

test('从对话改项目时自动带入原话，已有任务草稿须先确认、不能覆盖或混发', () => {
  assert.match(render({}, '添加筛选'), /已带入会话中的需求[^]*<textarea[^>]*>添加筛选<\/textarea>/)
  const pending = render({goal: '旧任务'}, '添加筛选')
  assert.match(pending, /添加筛选.*追加到需求末尾.*保留原草稿.*<textarea[^>]*>旧任务<\/textarea>/)
  assert.doesNotMatch(render({goal:'添加筛选'}, '添加筛选'), />追加到需求末尾<\/button>/)
})

test('手写字段独立优先，清空后跟随需求变化，保留原有草稿并安全显示', () => {
  assert.equal(manualTask('  第一行\n第二行', '', '保留全部').payload.title, '第一行')
  assert.equal(manualTask('新需求', '旧标题', '').payload.title, '旧标题')
  assert.equal(manualTask('新需求', '  ', '自定义').payload.acceptance, '自定义')
  const text = '🪴'.repeat(49)
  assert.equal(manualTask(text, '', '').payload.title, '🪴'.repeat(48))
  const html = render({goal: '统计数量', title: '任务 <标题>', acceptance: '输出 <script> 标签数量'})
  assert.match(html, /统计数量.*任务 &lt;标题&gt;.*输出 &lt;script&gt; 标签数量/)
  assert.doesNotMatch(html, /<script>|验证步骤/)
})

test('手动任务的字段上限与服务端一致，旧草稿超长时可编辑且不能提交', () => {
  const goal = '字'.repeat(12000), title = '题'.repeat(160), acceptance = '验'.repeat(8000)
  assert.equal(manualTask(goal, title, acceptance).error, '')
  for (const draft of [{goal: '  '}, {goal: goal + '尾'}, {goal, title: title + '尾'}, {goal, acceptance: acceptance + '尾'}]) {
    const html = render(draft)
    assert.match(html, /<button type="submit"[^>]*disabled/)
    if (draft.goal.trim()) assert.match(html, /尾[^]*role="alert"/)
  }
})
