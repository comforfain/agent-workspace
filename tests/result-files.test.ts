import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {Competition} from '../server/competition-store.ts'
import {loadComponent} from './render-component.ts'

const {FileLocation, ResultFiles, ArchiveLink} =
  await loadComponent<typeof import('../web/result-files.tsx')>('web/result-files.tsx')
const project = {id:'project',path:'D:/示例/项目'}
const workspaces = ['A','B'].map(slot=>({slot,path:'D:/任务/'+slot,branch:'task/'+slot}))
const task = {id:'task',projectId:project.id,workspaces}
const competition = {taskId:task.id,candidates:workspaces.map(item=>({...item,kind:'implementation'}))} as Competition
type Input = Parameters<typeof ResultFiles>[0]
const archiveHash = 'e'.repeat(64)
const render = (props:Partial<Input>={}, location={task,project,canOpenFolder:true}) =>
  renderToStaticMarkup(createElement(FileLocation.Provider,{value:location},
    createElement(ResultFiles,{taskId:task.id,projectId:project.id,slots:['A'],...props})))

test('单人和双人展示 A 副本与本轮改动包，清楚说明删除项只列在清单中',()=>{
  const html = render({archiveHash})
  assert.match(html,/打开 A 副本/)
  assert.doesNotMatch(html,/打开 B 副本|打开原项目/)
  assert.match(html,new RegExp('/pair/archive/'+archiveHash))
  assert.match(html,/ZIP.*删除.*清单/)
  assert.match(html,/查看路径/)
  assert.doesNotMatch(render({archiveHash:'../other'}),/下载|archive\//)
})

test('按实际可用方案提供副本，候选路径或分支不匹配时不能打开',()=>{
  const both = render({slots:['A','B'],competition})
  assert.match(both,/打开 A 副本.*打开 B 副本/)
  assert.doesNotMatch(both,/下载|打开原项目/)
  assert.doesNotMatch(render({slots:['B'],competition}),/打开 A 副本/)
  for (const patch of [{path:'wrong'},{branch:'wrong'},{slot:'A'}]) {
    const other = {...competition,candidates:[competition.candidates[0],{...competition.candidates[1],...patch}]}
    assert.doesNotMatch(render({slots:['B'],competition:other}),/打开 B 副本/)
  }
})

test('已采用和已撤销均优先到原项目，读取状态未核对时不猜测位置',()=>{
  for (const state of ['merged','rolled_back'] as const) {
    const html = render({state,archiveHash})
    assert.match(html,/打开原项目/)
    assert.doesNotMatch(html,/打开 A 副本|打开 B 副本/)
    assert.match(html,/本轮|任务结束时/)
  }
  assert.doesNotMatch(render({state:'unknown'}),/打开|查看路径/)
  assert.doesNotMatch(render({state:'interrupted'}),/打开 A 副本/)
  assert.doesNotMatch(render({}, {task,project,canOpenFolder:false}),/打开 A 副本/)
  assert.match(render({}, {task,project,canOpenFolder:false}),/查看路径|复制路径/)
})

test('任务、项目或候选记录不对应时，不提供错位的文件操作',()=>{
  for (const mismatch of [{taskId:'other'},{projectId:'other'},{competition:{...competition,taskId:'other'}}]) {
    assert.equal(render({...mismatch,archiveHash}),'')
  }
  assert.equal(render({}, {task:{...task,projectId:'other'},project,canOpenFolder:true}),'')
  assert.doesNotMatch(render({}, {task:{...task,workspaces:[...workspaces,workspaces[0]]},project,canOpenFolder:true}),/打开 A 副本/)
})

test('下载链接绑定合法归档摘要，旧稿与最终版显式区分',()=>{
  const show = (hash:string, draft=false) => renderToStaticMarkup(createElement(ArchiveLink,{hash,taskId:'任务/1',draft}))
  assert.match(show(archiveHash),/tasks\/%E4%BB%BB%E5%8A%A1%2F1\/pair\/archive\//)
  assert.match(show(archiveHash,true),/下载继续修改前的备份/)
  assert.doesNotMatch(show('foo?version=x'),/href|foo/)
})
