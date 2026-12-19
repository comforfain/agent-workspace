import assert from 'node:assert/strict'
import {test} from 'node:test'
import {listedTasks} from '../web/listed-tasks.ts'

const first = {projectId:'a', id:'one', status:'ready', title:'修复筛选', goal:'修复筛选，保留历史', createdAt:'2026-02-12T12:30:00.000Z'}
const second = {...first, id:'two', createdAt:'2024-02-29T00:20:00+08:00'}

test('仅返回当前项目原始任务对象，保留顺序和有效的闰日、时区',() => {
  const current = {...first, automatic:{stage:'complete',resuming:'pair'}, extra:'原始字段'}
  const {tasks,incomplete} = listedTasks([second,current],'a')
  assert.equal(incomplete,false)
  assert.equal(tasks[0],second)
  assert.equal(tasks[1],current)
  assert.deepEqual(listedTasks([],'a'),{tasks:[],incomplete:false})
  for (const invalid of [undefined,null,{},'tasks',false]) {
    assert.deepEqual(listedTasks(invalid,'a'),{tasks:[],incomplete:true})
  }
})

test('跳过导航入口、错误归属、不可用的时间和状态，不让异常记录覆盖同编号的正确行',() => {
  const ids = ['new','list','preview-demo','web-draft','.','..','',' ','/','a/b','other?item','..\u0000','\ud800','%2e']
  const dates = ['2026-02-29T10:00:00Z','2026-02-30','2026-00-02','2026-01-01T24:00:00Z','1','昨天','',null]
  const invalid = [null,false,{},[],{...first,projectId:'b'},{...first,title:'   '},{...first,goal:null},
    ...ids.map(id=>({...first,id})), ...dates.map(createdAt=>({...first,createdAt})),
    ...[{status:'unknown'},{status:['ready']},{pairStage:'__proto__'},{manualStage:[]},{manualStage:''},
      {automatic:null},{automatic:{stage:'constructor'}},{automatic:{stage:'complete',resuming:{}}}]
      .map(patch=>({...first,...patch}))]
  for (const task of invalid) {
    assert.deepEqual(listedTasks([task,first],'a'),{tasks:[first],incomplete:true})
  }
})

test('完全重复只计一次，标题、状态、执行或时间冲突后不采信任何一条同编号任务',() => {
  const copy = {...first,automatic:{stage:'complete'}}
  const repeated = listedTasks([copy,{...copy,automatic:{stage:'complete'}},second],'a')
  assert.equal(repeated.incomplete,true)
  assert.deepEqual(repeated.tasks,[copy,second])
  assert.equal(repeated.tasks[0],copy)
  for (const patch of [{title:'另一个任务'},{goal:'另一项需求'},{createdAt:second.createdAt},{status:'preparing'},
    {manualStage:'merge'},{pairStage:'writing'},{outcome:'merged'},{automatic:{stage:'complete'}}]) {
    const result = listedTasks([first,second,{...first,...patch},first],'a')
    assert.equal(result.incomplete,true)
    assert.deepEqual(result.tasks,[second])
  }
})
