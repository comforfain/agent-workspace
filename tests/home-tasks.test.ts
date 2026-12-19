import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {homePageSize, homeRows, loadHomeTasks, useHomeTasks} from '../web/home-tasks.ts'
import {historyNextStep} from '../web/task-history.ts'

const projects = ['a','b','c','d','e'].map(id => ({id, name:'同名项目', path:'D:/' + id}))
const row = (projectId:string, day:number) => ({
  projectId, id:projectId+'-'+day, title:'修复筛选｜须保留历史', goal:'修复筛选｜须保留历史功能',
  createdAt:new Date(Date.UTC(2026,1,day)).toISOString(), status:'ready' as const,
})

test('首页优先展示正在执行的任务，再按时间跨项目取三条，点击目标不依赖项目名', async () => {
  const result = await loadHomeTasks(projects.slice(0,2), new AbortController().signal, async path => ({
    tasks:path.includes('/a/') ? [row('a',9),{...row('a',1),pairStage:'reviewing'}] :
      [row('b',8),{...row('b',3),manualStage:'verify'},row('b',10)],
  }))
  assert.equal(result.failed,0)
  assert.deepEqual(result.failedProjects,[])
  const list = homeRows(result.tasks,'all',homePageSize)
  assert.deepEqual(list.counts,{all:5,running:2,decision:0,attention:0,applied:0,other:3})
  assert.equal(list.remaining,2)
  assert.deepEqual(list.rows.map(task => [task.id,task.project.path,task.group]),[
    ['b-3','D:/b','running'],['a-1','D:/a','running'],['b-10','D:/b','other'],
  ])
  assert.match(result.tasks[1].status,/B.*检查/)
  assert.equal(result.tasks[1].nextStep,historyNextStep({...row('a',1),pairStage:'reviewing'}))
  assert.equal(result.tasks[2].title,'修复筛选')
  assert.equal(result.tasks[2].status,'查看任务')
  assert.ok(!('goal' in result.tasks[2]))
})

test('并发有上限，只读已登记项目，不重复读取，某个项目失败不会清空其他结果', async () => {
  const calls:string[] = []
  let active = 0, peak = 0
  const result = await loadHomeTasks([...projects,projects[0]],new AbortController().signal,async (path,body,signal) => {
    calls.push(path)
    assert.equal(body,undefined)
    assert.ok(signal && !signal.aborted)
    peak = Math.max(peak,++active)
    await Promise.resolve()
    active--
    const id = path.split('/')[2]
    if (id === 'a') throw Error('不可用')
    return {tasks:[row(id,1)]}
  })
  assert.equal(result.failed,1)
  assert.deepEqual(result.failedProjects,[projects[0]])
  assert.equal(peak,3)
  assert.deepEqual(calls.sort(),projects.map(p => '/projects/'+p.id+'/tasks'))
  assert.equal(result.tasks.length,4)
  assert.equal(homeRows(result.tasks,'all',homePageSize).rows.length,3)
  assert.ok(result.tasks.every(t => t.project.id !== 'a'))
})

test('待处理筛选覆盖首屏外的旧任务，进行中的手动复查只算一次，保留同名项目各自的目标',async () => {
  const result = await loadHomeTasks(projects.slice(0,2),new AbortController().signal,async path => ({
    tasks:path.includes('/a/') ? [row('a',9),row('a',8),row('a',7),{...row('a',1),status:'awaiting_approval'}]
      : [{...row('b',3),pairStage:'failed',manualStage:'verify'},{...row('b',1),pairStage:'attention'},
        {...row('b',2),id:'web-draft'}],
  }))
  assert.equal(result.failed,1)
  const all = homeRows(result.tasks,'all',homePageSize)
  assert.deepEqual(all.counts,{all:6,running:1,decision:0,attention:2,applied:0,other:3})
  assert.deepEqual(all.rows.map(t=>t.id),['b-3','a-9','a-8'])
  assert.equal(all.rows[0].status,'正在检查结果')
  assert.deepEqual(homeRows(result.tasks,'attention',homePageSize).rows.map(t=>t.id),['a-1','b-1'])
  assert.deepEqual(homeRows(result.tasks,'running',homePageSize).rows.map(t=>t.id),['b-3'])
  assert.equal(homeRows(result.tasks,'all',12).remaining,0)
})

test('任务不能串到其他项目或进入新建入口，异常响应不会把未核实的任务当成已完成', async () => {
  const result = await loadHomeTasks(projects.slice(0,2),new AbortController().signal,async path => ({
    tasks:path.includes('/a/') ? [row('b',5),{...row('a',9),id:'new'}, {...row('a',4),createdAt:'bad'}] :
      [{...row('b',6),automatic:{stage:'implementing'}},{...row('b',3),status:'awaiting_approval'}],
  }))
  assert.equal(result.failed,1)
  assert.deepEqual(result.tasks.map(t => t.id),['b-6','b-3'])
  assert.equal(result.tasks[0].group,'running')
  assert.equal(result.tasks[0].status,'制作两版网页')
  assert.match(result.tasks[1].status,/确认/)
})

test('等你决定和已采用按项目汇总后再分页，选版、网页采纳、撤销和正在复验的任务不计为已采用', async () => {
  const result = await loadHomeTasks(projects.slice(0,2),new AbortController().signal,async path => ({
    tasks:path.includes('/a/') ? [
      {...row('a',8),outcome:'merged',pairStage:'passed'}, {...row('a',7),outcome:'web_adopted',automatic:{stage:'attention'}},
      {...row('a',6),outcome:'rolled_back',pairStage:'written'}, {...row('a',5),outcome:'options'},
      {...row('a',4),outcome:'reviewed'}, {...row('a',3),outcome:'web_proposed'},
    ] : [
      {...row('b',8),outcome:'options',manualStage:'verify'}, {...row('b',6),pairStage:'passed'},
      {...row('b',1),outcome:'merged'}, row('b',2),
    ],
  }))
  assert.equal(result.failed,0)
  const decision = homeRows(result.tasks,'decision',homePageSize)
  assert.deepEqual(decision.counts,{all:10,running:1,decision:4,attention:0,applied:2,other:3})
  assert.deepEqual(decision.rows.map(item => item.id),['b-6','a-5','a-4'])
  assert.equal(decision.remaining,1)
  assert.equal(homeRows(result.tasks,'decision',12).rows.at(-1)?.id,'a-3')
  const applied = homeRows(result.tasks,'applied',homePageSize)
  assert.deepEqual(applied.rows.map(item => item.id),['a-8','b-1'])
  assert.deepEqual(homeRows(result.tasks,'other',homePageSize).rows.map(item => item.id),['a-7','a-6','b-2'])
  assert.ok(!('outcome' in applied.rows[0]) && !('goal' in applied.rows[0]))
})

test('旧服务省略结果字段时任务仍可打开，未知的写入结果不能算作采用', async () => {
  const result = await loadHomeTasks(projects.slice(0,1),new AbortController().signal,async () => ({
    tasks:[row('a',1),{...row('a',2),outcome:'__proto__' as never}],
  }))
  assert.equal(result.failed,0)
  assert.deepEqual(result.tasks.map(task => [task.id,task.group]),[['a-2','attention'],['a-1','other']])
  assert.match(result.tasks[0].status,/核对记录/)
  assert.equal(homeRows(result.tasks,'applied',homePageSize).counts.applied,0)
})

test('离开首页时取消读取，迟到的结果不返回，也不再调度后续项目', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(loadHomeTasks(projects, controller.signal, async () => {
    calls++
    controller.abort()
    return {tasks:[]}
  }), {name:'AbortError'})
  assert.equal(calls,1)
})

test('同名项目的失败名单去重且按登记顺序排列，保留合法任务和可核实的下一步',async () => {
  const good = {...row('a',1),outcome:'merged' as const}
  const result = await loadHomeTasks([...projects,projects[0]],new AbortController().signal,async path => {
    const id = path.split('/')[2]
    if (id === 'a') {
      await Promise.resolve()
      return {tasks:[good,{...good},null,row('b',1)]}
    }
    if (id === 'b') return {tasks:{unexpected:true}}
    if (id === 'c') throw new Error('读取失败')
    if (id === 'd') return {tasks:[row(id,2),{...row(id,2),outcome:'merged'},row(id,2),row(id,3)]}
    return {tasks:[]}
  })
  assert.equal(result.failed,4)
  assert.deepEqual(result.failedProjects,projects.slice(0,4))
  assert.deepEqual(result.tasks.map(task => task.id),['d-3','a-1'])
  assert.equal(result.tasks[1].nextStep,historyNextStep(good))
  assert.ok(result.tasks[1].nextStep)
  assert.equal(homeRows(result.tasks,'all',3).counts.applied,1)
})

test('多个项目声称拥有同一任务时隐藏所有冲突行，不能由返回顺序决定打开哪个项目',async () => {
  for (const slow of ['a','b','c']) {
    const result = await loadHomeTasks(projects.slice(0,4),new AbortController().signal,async path => {
      const id = path.split('/')[2]
      if (id === slow) await Promise.resolve()
      if (id === 'd') return {tasks:[]}
      return {tasks:[{...row(id,2),id:'collision',outcome:'merged'},row(id,1)]}
    })
    assert.equal(result.failed,3)
    assert.deepEqual(result.failedProjects,projects.slice(0,3))
    assert.deepEqual(result.tasks.map(task => task.id),['a-1','b-1','c-1'])
    assert.equal(homeRows(result.tasks,'all',3).counts.applied,0)
  }
})

test('项目内记录相互矛盾时，另一个项目声称拥有该编号也不能恢复入口',async () => {
  for (const reverse of [false,true]) {
    const targets = projects.slice(0,2)
    if (reverse) targets.reverse()
    const result = await loadHomeTasks(targets,new AbortController().signal,async path => {
      const id = path.split('/')[2]
      const shared = {...row(id,1), id:'duplicate'}
      return {tasks:id === 'a' ? [shared,{...shared,outcome:'merged'}] : [shared,row('b',3)]}
    })
    assert.deepEqual(result.failedProjects,targets)
    assert.deepEqual(result.tasks.map(task => task.id),['b-3'])
  }
})

test('初次渲染不依赖浏览器，空项目和等待加载分开表示', async () => {
  function Home({empty}:{empty:boolean}) {
    const {tasks,loading,failed,failedProjects}=useHomeTasks(empty ? [] : projects)
    return createElement('output',null,[tasks.length,loading,failed,failedProjects?.length].join('/'))
  }
  assert.match(renderToStaticMarkup(createElement(Home,{empty:true})),/0\/false\/0\/0/)
  assert.match(renderToStaticMarkup(createElement(Home,{empty:false})),/0\/true\/0\/0/)
  assert.deepEqual(await loadHomeTasks([],new AbortController().signal,async () => assert.fail()),{tasks:[],failed:0,failedProjects:[]})
})
