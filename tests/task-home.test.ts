import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement, type ComponentProps} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {loadComponent} from './render-component.ts'

const {ProjectHistory, RecentCards, ProjectTasks} = await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')
const {AutomaticProgress} = await loadComponent<typeof import('../web/task-progress.tsx')>('web/task-progress.tsx')
type Item = ComponentProps<typeof ProjectHistory>['tasks'][number]
const item = (id: string, automatic?: Item['automatic']): Item => ({
  id, title: id + '｜完整的需求', goal: id + '｜完整的需求和检查标准', createdAt: '2026-12-13T00:00:00Z',
  status: 'ready', automatic,
})
const render = (tasks: Item[]) => renderToStaticMarkup(createElement(ProjectHistory, {
  tasks, onSelect: () => assert.fail('加载列表不能打开任务'),
}))

test('从侧栏先看项目任务，制作网页单独填写，从会话带入需求先看计划', () => {
  const page = (initialView?:string,initialGoal?:string) => renderToStaticMarkup(createElement(ProjectTasks,{
    project:{id:'local',name:'示例',path:'D:/example'}, initialView,initialGoal,renderHeader:t=>t,
    onSession:() => assert.fail('查看列表不能创建会话'),
  }))
  const list = page('list')
  assert.match(list,/项目任务.*试用示例.*制作网页.*修改项目.*正在读取任务/)
  assert.doesNotMatch(list,/automatic-goal|<textarea|自动协作/)
  const blank = page('web-draft')
  assert.match(blank,/任务列表.*你想做一个什么样的网页.*查看协作计划/)
  for (const draft of [blank,page('web-draft','做个投票页面')]) {
    assert.doesNotMatch(draft,/下方的「修改项目」|正在读取任务/)
  }
  assert.match(page('web-draft','做个投票页面'),/任务列表.*确认协作计划.*做个投票页面.*确认后才会发送/)
  assert.match(render([item('一'),item('二')]),/按任务状态筛选.*查找项目任务/)
})

test('首页展示最多三项真实任务，进行中优先且不泄露完整需求，空项目可直接试用示例', () => {
  const home = (tasks: Item[]) => renderToStaticMarkup(createElement(RecentCards, {
    tasks, disabled: true, onSelect: () => assert.fail('渲染不能直接进入任务'),
  }))
  const empty = home([])
  assert.match(empty, /全部任务.*内置示例，不调用模型/)
  const history = home([item('第一项'), item('第二项'), item('第三项'), item('<运行中>', {stage: 'checking'})])
  assert.match(history, /&lt;运行中&gt;.*检查页面.*第一项.*查看任务.*第二项/)
  assert.doesNotMatch(history, /完整的需求和检查标准|第三项|内置示例|已采纳|已合并/)
  for (const text of [empty, history]) assert.doesNotMatch(text, /<button(?![^>]*disabled)/)
})

test('进行中的任务优先，保留原列表顺序，不把普通工作区当作已完成网页', () => {
  const tasks = [item('代码任务'), item('页面二', {stage: 'complete'}), item('页面三', {stage: 'attention'}),
    item('页面四'), item('页面五'), item('后台任务', {stage: 'checking'})]
  const html = render(tasks)
  assert.match(html, /查找项目任务.*1 项进行中.*后台任务.*检查页面.*代码任务.*查看任务.*页面二.*查看网页效果.*页面三.*需要查看/)
  assert.match(html, /aria-expanded="false">查看其余 2 项任务/)
  assert.doesNotMatch(html, /页面四|页面五|已采纳|已合并/)
  assert.equal(tasks[0].id, '代码任务')
  assert.equal(tasks.at(-1)?.id, '后台任务')
})

test('准备、手动对比、融合、检查和继续优化都留在列表前面，覆盖上轮的完成状态', () => {
  const tasks: Item[] = [item('旧任务'), item('更早的任务'), {...item('准备'), status: 'preparing'},
    {...item('实现'), manualStage: 'implement'}, {...item('融合'), manualStage: 'fusion'},
    {...item('验收'), manualStage: 'verify'}, {...item('再改', {stage: 'complete'}), manualStage: 'improve'}]
  const html = render(tasks)
  assert.match(html, /5 项进行中.*正在准备工作区.*正在制作两版.*正在融合方案 C.*正在检查结果.*正在优化网页.*旧任务/)
  assert.equal(html.match(/data-state="running"/g)?.length, 5)
  assert.doesNotMatch(html, /更早的任务|查看网页效果/)
  const home = renderToStaticMarkup(createElement(RecentCards, {tasks, disabled: false, onSelect() {}}))
  assert.match(home, /正在准备工作区.*正在制作两版.*正在融合方案 C/)
  assert.doesNotMatch(home, /旧任务|更早的任务/)
})

test('任务较少时不用搜索，内容按纯文本显示，折叠列表不隐藏进行中的任务', () => {
  assert.match(render([]), /还没有协作任务.*改已有程序.*修改项目.*做新网页/)
  const single = render([item('<script>')])
  assert.match(single, /&lt;script&gt;/)
  assert.doesNotMatch(single, /查找项目任务|查看其余|<script>/)
  const active = render(Array.from({length: 6}, (_, i) => item(String(i), {stage: 'implementing'})))
  assert.equal(active.match(/制作两版网页/g)?.length, 6)
  assert.doesNotMatch(active, /查看其余/)
})

test('简明进度只展示本次会执行的阶段，具体步骤可展开，停止期间不宣称成功', () => {
  const progress = (status: NonNullable<Item['automatic']>) => renderToStaticMarkup(createElement(AutomaticProgress, {
    status, busy: false, cancel() { assert.fail('读进度不应停止任务') },
  }))
  const simple = progress({stage: 'advising'})
  assert.match(simple, /制作网页.*本机检查.*aria-current="step">比较方案.*<details class="stage-details"><summary>查看执行步骤/)
  assert.doesNotMatch(simple, /按需优化|已采纳/)
  const resumed = progress({stage: 'recommending', pipeline: true, resuming: 'fusion'})
  assert.match(resumed, /本机检查.*比较方案.*按需优化/)
  assert.doesNotMatch(resumed, /制作网页|制作两版网页/)
  assert.doesNotMatch(progress({stage: 'stopping'}), /查看执行步骤|aria-current="step"|已停止/)
})
