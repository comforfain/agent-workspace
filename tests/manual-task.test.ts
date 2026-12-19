import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { manualTask, previewOptions } from '../web/manual-task.ts'
import { loadComponent } from './render-component.ts'

const { CreateTask } = await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')

function render(draft: Record<string, string | undefined>, initialGoal?: string) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const read:string[] = []
  Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: {
    getItem(key: string) {
      read.push(key)
      return draft[key.split('.').at(-1)!] ?? null
    },
  }})
  try {
    const html = renderToStaticMarkup(createElement(CreateTask, {
      project: {id: 'demo', name: '示例', path: 'demo'},
      chat:initialGoal === undefined ? undefined : {
        source:{projectId:'demo',path:'demo',text:initialGoal,fromWorkspace:true,draftKey:'s1'},
        close:() => assert.fail('渲染不能关闭核对栏'),
      },
      onCreated: () => assert.fail('读取草稿不能创建任务'),
    }))
    const prefix = initialGoal === undefined ? 'demo.' : 'chat.["demo","demo","s1",true,null].'
    assert.ok(read.length > 0 && read.every(key => key.startsWith('agent-workspace.task.' + prefix)))
    return html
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
  assert.match(html, /电脑网页预览[^]*不需要[^]*只看外观[^]*能试按钮/)
  assert.doesNotMatch(html, /加入可操作的预览|加入外观预览|先删掉加上的那段话/)
})

function selectedPreview(html: string) {
  const radios = html.match(/<input\b[^>]*\btype="radio"[^>]*>/g) ?? []
  assert.equal(radios.length, 3)
  assert.equal(radios.filter(tag => tag.includes('checked=""')).length, 1)
  return ['不需要', '只看外观', '能试按钮'][radios.findIndex(tag => tag.includes('checked=""'))]
}

test('恢复网页预览选择只影响交付要求，正文、单人分工和标题检查保持原样', () => {
  const goal = '只改标题'
  for (const [preview, label] of [['', '不需要'], ['appearance', '只看外观'], ['interactive', '能试按钮'], ['unknown', '不需要']]) {
    const html = render({goal, preview})
    assert.equal(selectedPreview(html), label)
    assert.ok(html.includes('>' + goal + '</textarea>'))
    // 下方选项列出所有方式的用量，只看当前安排。
    const plan = html.split('class="method-options"')[0]
    assert.match(plan, /调用 AI 1 次.*建议单人修改/s)
    assert.match(html, /核对改动处的文字和样式/)
    assert.doesNotMatch(plan, /建议双人协作|调用 AI 4 次/)
  }
})

test('核对时只加入选中的 HTML 要求，保留正文原样和用户的检查要求', () => {
  const [interactive, appearance] = previewOptions
  assert.deepEqual(previewOptions.map(({id, label}) => [id, label]), [['interactive', '能试按钮'], ['appearance', '只看外观']])
  assert.match(interactive.text, /preview\.html.*首屏无需脚本.*普通脚本.*唯一 id.*getElementById.*addEventListener.*click.*input.*change.*textContent.*hidden/)
  assert.doesNotMatch(interactive.text, /Preview\.tsx|React/)
  assert.match(appearance.text, /preview\.html.*电脑浏览器/)
  const goal = '  给任务列表加筛选。\n  保留原业务逻辑。'
  const suggestions = ['检查筛选条件']
  const base = manualTask(goal, '', '', suggestions)
  assert.deepEqual(manualTask(goal, '', '', suggestions, 'unknown'), base)
  for (const option of previewOptions) {
    const sent = manualTask(goal, '', '', suggestions, option.id)
    assert.equal(sent.error, '')
    assert.deepEqual(sent.payload, {...base.payload, goal:goal + '\n' + option.text})
    assert.equal(manualTask(goal, '', '只检查原按钮', suggestions, option.id).payload.acceptance, '只检查原按钮')
  }
})

test('旧需求已有完整模板时保留原文，切换分工或恢复另一种选择都不会叠加模板', () => {
  for (const included of previewOptions) {
    const goal = '给任务列表加筛选。\n' + included.text + '\n保留原业务逻辑。'
    for (const option of previewOptions) {
      assert.equal(manualTask(goal, '', '', [], option.id).payload.goal, goal)
    }
    for (const method of ['solo', 'pair', 'compare']) {
      const html = render({goal, method, preview:'interactive'})
      assert.ok(html.includes('>' + goal + '</textarea>'))
      assert.match(html, /需求里已有预览要求/)
    }
  }
})

test('预览选项不能单独成为需求，旧模板也不能代替用户正文', () => {
  assert.ok(manualTask(previewOptions.map(item => item.text).join('\n'), '', '').error)
  for (const option of previewOptions) {
    const empty = manualTask('   ', '', '', [], option.id)
    assert.equal(empty.payload.goal.trim(), '')
    assert.equal(empty.payload.title, '')
    const html = render({preview:option.id})
    assert.equal(selectedPreview(html), option.label)
    assert.match(html, /先写下你想改的地方[^]*<button type="submit"[^>]*disabled/)
    const onlyTemplate = '  \n' + option.text + '\n'
    assert.ok(manualTask(onlyTemplate, '', '').error)
    assert.match(render({goal:onlyTemplate}), /<button type="submit"[^>]*disabled/)
  }
})

test('按最终发送的正文和预览模板计算 12000 字限额，超长时不截断草稿', () => {
  for (const option of previewOptions) {
    const goal = '字'.repeat(12000 - option.text.length - 1)
    const full = manualTask(goal, '', '', [], option.id)
    assert.equal(full.payload.goal.length, 12000)
    assert.equal(full.error, '')
    assert.match(manualTask(goal + '尾', '', '', [], option.id).error, /12000/)
    assert.match(render({goal:goal + '尾', preview:option.id}), /尾<\/textarea>[^]*12000[^]*<button type="submit"[^>]*disabled/)
    assert.equal(manualTask(goal + '尾', '', '').error, '')
  }
})

test('用户只提到文件或手写过预览需求时，不代替用户选方式或改写原文', () => {
  const goal = '保留 preview.html 和 Preview.tsx。\n  给现有按钮加提示。'
  const html = render({goal})
  assert.ok(html.includes('>' + goal + '</textarea>'))
  assert.equal(selectedPreview(html), '不需要')
  assert.doesNotMatch(html, /需求里已有预览要求/)
  assert.equal(manualTask(goal, '', '').payload.goal, goal)
  assert.ok(manualTask(goal, '', '', [], 'interactive').payload.goal.includes(previewOptions[0].text))
})

test('聊天原文未改但已有预览选择时，新消息不能悄悄覆盖旧草稿', () => {
  const draft = {source:'旧需求', goal:'旧需求', preview:'appearance'}
  const html = render(draft, '新需求')
  assert.match(html, /追加到需求末尾.*只用新消息.*保留原草稿.*<textarea[^>]*readonly[^>]*>旧需求<\/textarea>/i)
  assert.equal(selectedPreview(html), '只看外观')
  assert.match(html, /先选要用哪份需求。.*type="submit".*disabled/)
  assert.doesNotMatch(render(draft, draft.source), /保留原草稿/)
})

test('从对话改项目时自动带入原话，已有任务草稿须先确认、不能覆盖或混发', () => {
  assert.match(render({}, '添加筛选'), /<dialog.*核对修改需求.*返回聊天.*从原项目新建任务.*不会带入助手回复[^]*<textarea[^>]*>添加筛选<\/textarea>/)
  const pending = render({goal: '旧任务'}, '添加筛选')
  assert.match(pending, /添加筛选.*追加到需求末尾.*只用新消息.*保留原草稿.*<textarea[^>]*readonly[^>]*>旧任务<\/textarea>/i)
  assert.match(pending, /先选要用哪份需求。.*type="submit".*disabled/)
  assert.match(render({goal:'  '}),/先写下你想改的地方。/)
  assert.match(render({},'修改项目'),/正在准备项目，请稍等。/)
  assert.doesNotMatch(render({goal:'添加筛选'}, '添加筛选'), />追加到需求末尾<\/button>/)
})

test('核对栏保留缩进和编辑，区分原文、未编辑过的草稿和有自定义要求的旧稿', () => {
  const message = '  新的需求\n    保留缩进'
  const fresh = render({source:'上一条',goal:'上一条'},message)
  assert.ok(fresh.includes('>' + message + '</textarea>'))
  assert.doesNotMatch(fresh,/追加到需求末尾|上一条/)
  const edited = render({source:message,goal:'手动修改后的需求'},message)
  assert.match(edited,/手动修改后的需求/)
  assert.doesNotMatch(edited,/追加到需求末尾/)
  const custom = render({source:'旧需求',goal:'旧需求',acceptance:'检查旧按钮'},message)
  assert.match(custom,/追加到需求末尾[^]*检查旧按钮/)
  assert.match(render({source:'旧需求',goal:''},message),/保留原草稿/)
  const long = render({goal:'字'.repeat(11999)},message)
  assert.match(long, /disabled="">追加到需求末尾.*追加会超过字数上限/)
  assert.doesNotMatch(render({goal:'单独的项目草稿'}), /<dialog|只带入|返回聊天/)
})

test('新消息覆盖未改过的聊天草稿时，按新需求给建议，避免沿用旧分工', () => {
  const html = render({source:'旧需求',goal:'旧需求',method:'auto'},'增加任务筛选，保留原有业务逻辑')
  assert.match(html,/建议双人协作/)
  assert.doesNotMatch(html,/已选并行竞技/)
  const edited = render({source:'已有需求',goal:'手动修改',method:'compare'},'已有需求')
  assert.match(edited,/已选并行竞技/)
})

test('已经保存过任务的草稿重新打开时只提示查看原任务，不能直接再次提交', () => {
  for (const chat of [undefined,'上次的请求']) {
    const html = render({createdTask:'saved',goal:'上次的请求'}, chat)
    assert.match(html,/任务已保存.*避免重复启动.*查看已建任务.*另写一条需求/)
    assert.doesNotMatch(html,/type="submit"|确认并开始|仅保存任务|创建副本并选择模型/)
  }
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
