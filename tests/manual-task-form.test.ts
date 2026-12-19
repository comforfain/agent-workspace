import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {loadComponent} from './render-component.ts'

const {CreateTask} = await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')

function form(draft: Record<string, string | undefined> = {}, auto?: {text:string; fromWorkspace?:boolean; messageId?:number}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: {
    getItem: (key: string) => draft[key.split('.').at(-1)!] ?? null,
  }})
  try {
    return renderToStaticMarkup(createElement(CreateTask, {
      project: {id: 'sample', name: '样例', path: 'demo'},
      chat: auto && {source:{projectId:'sample',path:'demo',draftKey:'x',mode:'auto',fromWorkspace:false,...auto},
        mode:'auto',close:() => assert.fail('不能自动关闭')},
      onCreated: () => assert.fail('渲染不能创建任务'),
    }))
  } finally {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
}

test('先写需求，检查中仍能看见进度，自动填写的两项可展开且按钮不会提交', () => {
  const html = form({goal: '给阅读列表加筛选'})
  assert.match(html, /manual-goal.*给阅读列表加筛选.*正在检查项目文件.*manual-defaults/)
  assert.doesNotMatch(html, /从零开始/)
  assert.match(html, /<button type="button"[^>]*aria-expanded="false" aria-controls="manual-fields">.*查看或修改/)
  assert.match(html, /id="manual-fields" hidden=""[^]*value="给阅读列表加筛选"[^]*验证步骤/)
  assert.match(html, /<button type="submit"[^>]*disabled/)
})

test('写之前就能选分工，建议和手选分开，确认页之前不启动助手', () => {
  const empty=form()
  assert.doesNotMatch(empty, /<details[^>]*class="plan-adjust"/)
  assert.match(empty, /单人修改.*文字或样式.*双人协作.*功能或修故障.*并行竞技.*对比两种做法/)
  assert.match(empty,/选择协作方式.*单人修改.*双人协作.*并行竞技.*下一步，确认任务/)
  assert.match(empty,/填写需求后会给出建议/)
  assert.match(form({goal:'字'.repeat(12001)}),/需求超过 12000 字/)
  assert.match(form({goal:'改一下首页标题'}),/建议单人修改.*调用 AI 1 次/)
  assert.match(form({goal:'增加任务筛选，保留原有业务逻辑'}),/建议双人协作.*最多调用 AI 4 次/)
  const compare = form({goal:'请两人各做一版给我对比'})
  assert.match(compare,/建议并行竞技.*2 次，含修复最多 4 次/)
  assert.match(form({goal:'给任务列表加筛选',method:'compare'}),/已选并行竞技.*建议双人协作.*按你的选择继续/)
  assert.match(form({goal:'改一下首页标题',method:'solo'}),/已选单人修改.*当前还不能单人修改/)
  assert.doesNotMatch(compare,/确认并开始|确认让两人|<select/)
})

test('换聊天需求前核对手选分工和自动修复，不悄悄切换方案或用量', () => {
  for (const settings of [{method:'solo'}, {compareRepair:'off'}]) {
    const html = form({source:'旧需求',goal:'旧需求', ...settings}, {text:'请两人各做一版新的管理台'})
    assert.match(html,/分工.*只用新消息.*保留原草稿.*readonly=""[^>]*>旧需求/i)
    assert.doesNotMatch(html,/确认并开始|确认让两人/)
  }
})

test('自动协作可直接看安排，展示实际要发的需求和检查内容，准备好前不能开始', () => {
  const text = '帮我重新设计任务管理页面，增加筛选功能，保留原有业务逻辑。'
  const html = form({}, {text})
  assert.match(html,/确认任务.*返回修改需求.*<details open="".*即将发送的内容/)
  assert.ok(html.includes(text))
  assert.match(html,/怎么检查[^]*切换筛选条件[^]*业务逻辑保持不变[^]*在电脑上查看页面[^]*验证步骤/)
  assert.match(html,/自动安排.*最多调用 AI 4 次.*建议双人协作.*A 修改.*B 复核.*按需修复一次.*调整分工/)
  assert.match(html,/正在检查项目文件[^]*disabled="">仅保存任务/)
  assert.doesNotMatch(html,/下一步，确认任务|按需求自动安排/)
  assert.match(form({},{text:'改一下首页标题'}),/自动安排.*调用 AI 1 次.*建议单人修改.*当前还不能单人修改/)
  assert.match(form({},{text:'请两人各做一版给我对比'}),/自动安排.*建议并行竞技.*你对比选版/)
})

test('关闭两版自动修复后重新打开同一草稿，检查要求和用量仍按原选择展示', () => {
  const text = '请两人各做一版给我对比'
  const html = form({goal:text,source:text,compareRepair:'off'}, {text})
  assert.match(html,/不自动修复，最多调用 AI 2 次.*分别检查.*你对比选版/)
  assert.doesNotMatch(html,/按需各修一次|含修复最多 4 次/)
  assert.match(form({},{text}),/含修复最多 4 次.*按需各修一次/)
})

test('自动确认页把预览说明单独收起，需求、核对要求和调用次数仍能直接看到', () => {
  const text = '只改一下首页标题'
  for (const [preview,label] of [['interactive','能试按钮'], ['appearance','只看外观']]) {
    const html = form({goal:text, source:text, preview},{text})
    assert.match(html,/<details open="".*即将发送的内容.*只改一下首页标题.*核对改动处的文字和样式/s)
    assert.match(html, new RegExp('<details class="preview-request"><summary>电脑网页预览 · ' + label + '.*查看附加要求.*preview\\.html.*自动安排.*调用 AI 1 次.*建议单人修改','s'))
    assert.equal(html.match(/preview\.html/g)?.length, 1)
  }
})

test('刷新后保存结果尚未核实，先查原任务，不开放确认按钮或保存入口', () => {
  const text = '请各做一版'
  const pendingCreation = JSON.stringify({requestId:crypto.randomUUID(),mode:'compare',compareRepair:false})
  for (const source of [undefined,{text}]) {
    const html = form({goal:text,source:text,pendingCreation},source)
    assert.match(html,/核对上次保存.*正在查找上次的任务/)
    assert.doesNotMatch(html,/确认并开始|下一步，确认任务|仅保存任务|确认让两人|创建副本并选择模型/)
    const saved = form({goal:text,source:text,pendingCreation,createdTask:'done'},source)
    assert.match(saved,/任务已保存.*查看已建任务/)
    assert.doesNotMatch(saved,/正在查找上次的任务/)
  }
})

test('来自副本、历史消息、有冲突或自定义内容的需求先回编辑页，已建任务不会重复开始', () => {
  const text = '增加任务筛选'
  for (const input of [{text,fromWorkspace:true},{text,messageId:1},{text:' '},{text:'字'.repeat(12001)}]) {
    assert.match(form({},input),/下一步，确认任务/)
  }
  const draft = {goal:text,source:text}
  assert.match(form({...draft,method:'compare'}, {text}),/已选并行竞技.*按需求自动安排.*下一步，确认任务/s)
  assert.match(form({...draft,goal:'用户手写的旧需求'}, {text:'新的内容'}),/只用新消息.*保留原草稿/)
  const custom = form({...draft,acceptance:'只做自定义检查'}, {text})
  assert.match(custom,/只做自定义检查.*下一步，确认任务/)
  assert.doesNotMatch(custom,/切换筛选条件/)
  const saved = form({...draft,createdTask:'abc'}, {text})
  assert.match(saved,/查看已建任务/)
  assert.doesNotMatch(saved,/确认并开始|下一步，确认任务/)
})

test('从聊天创建任务显示已选分工和用量，不把选择当成修改需求或开始授权', () => {
  const project = {id:'sample', name:'样例', path:'demo'}
  const stop = () => assert.fail('核对需求时不能创建任务或关闭表单')
  function render(mode:'pair'|'compare',text:string) {
    const source = {projectId:project.id,path:project.path,draftKey:'draft',text,fromWorkspace:false}
    return renderToStaticMarkup(createElement(CreateTask,{
      project, onCreated:stop, chat:{source,mode,close:stop},
    }))
  }
  const compare = render('compare','改一下首页标题')
  assert.match(compare,/改一下首页标题<\/textarea>.*已选并行竞技.*确认前可以改选.*各做一版.*调用 AI 2 次/)
  assert.doesNotMatch(compare,/建议单人修改|确认并开始|确认让两人/)
  const pair = render('pair','')
  assert.match(pair,/你可以在这里写需求.*已选双人协作.*A 负责修改，B 检查问题.*最多调用 AI 4 次/)
  assert.doesNotMatch(pair,/只带入|你上次发的修改要求|建议单人修改/)
})

test('手写标题、追加的检查建议和超长草稿始终展开，出错时可以看到原文并修改', () => {
  for (const draft of [{title: '自定义标题'}, {acceptance: '请保留已有测试'}, {goal: '字'.repeat(12001)}]) {
    const html = form({goal: '添加筛选', ...draft})
    assert.match(html, /id="manual-fields"><p[^]*任务标题<input[^]*怎么检查改得对不对？<textarea/)
    assert.doesNotMatch(html, /aria-controls="manual-fields"/)
    if (draft.goal) assert.match(html, /role="alert">需求超过 12000 字/)
    else assert.ok(html.includes(draft.title ?? draft.acceptance!))
  }
})
