import assert from 'node:assert/strict'
import test from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {loadComponent} from './render-component.ts'

const {ProjectManager, ProjectStatus, sizeLabel, managementBlocked} =
  await loadComponent<typeof import('../web/project-management.tsx')>('web/project-management.tsx')
const {ProjectStart} = await loadComponent<typeof import('../web/project-start.tsx')>('web/project-start.tsx')
const unused = ():never => assert.fail('显示项目列表时不能触发操作')
const first = {id:'a', name:'书 & 画', path:'D:\\第一份\\书 & 画'}
const second = {...first,id:'b',path:'D:\\第二份\\书 & 画'}
const workspace = {projects:[first,second],removedProjects:[],defaultAgentId:'',agents:[],sessions:[],defaultProjectPath:''}
const props = {queue:[],refresh:unused,close:unused,onRemoved:unused}

test('项目管理按编号选中同名项目，显示可区分的位置，未检查完成前不提供修改入口', () => {
  const html = renderToStaticMarkup(createElement(ProjectManager,{...props,workspace,current:second}))
  assert.match(html,/项目管理.*本地项目.*已移除/)
  assert.match(html,/aria-pressed="false".*>第一份<\/small>.*aria-pressed="true".*>第二份<\/small>/)
  assert.match(html,/项目详情.*书 &amp; 画.*第二份/)
  assert.doesNotMatch(html,/确认修复路径|从列表移除|确认移除|统计大小/)
})

test('首页保留点击项目名打开的操作，管理入口独立，列表为空时仍可恢复最后一个项目', () => {
  const home = (projects:typeof first[]) => renderToStaticMarkup(createElement(ProjectStart,{
    projects,removedCount:1,onAdd:unused,onDemo:unused,onSelect:unused,onFind:unused,onEdit:unused,onTask:unused,onManage:unused,
  }))
  assert.match(home([first]),/打开项目 · .*提问.*修改.*任务.*管理项目 · /)
  assert.match(home([]),/查看已移除的项目（1）/)
  const html = renderToStaticMarkup(createElement(ProjectManager,{
    ...props,workspace:{...workspace,projects:[],removedProjects:[second]},
  }))
  assert.match(html,/aria-pressed="true">已移除.*第二份.*恢复到列表/)
  assert.doesNotMatch(html,/确认移除|从列表移除/)
})

test('目录缺失、暂不可访问和路径正常分别显示，正在执行和本标签未完成队列均会阻止移除或修复',()=>{
  const info = {path:first.path,location:'available' as const,tasks:2,sessions:3,busy:false}
  for(const [location,message] of [['available','路径正常'],['missing','找不到文件夹'],['unavailable','暂时无法访问']] as const) {
    const html = renderToStaticMarkup(createElement(ProjectStatus,{info:{...info,location}}))
    assert.ok(html.includes(message))
    assert.match(html,/2 条任务.*3 个会话/)
  }
  assert.equal(managementBlocked(info,false),'')
  assert.match(managementBlocked(info,true),/队列/)
  assert.match(managementBlocked({...info,busy:true},false),/使用中/)
})

test('文件大小区分空目录、完整结果和部分统计',()=>{
  assert.equal(sizeLabel({bytes:0,files:0,partial:false}),'0 字节 · 0 个文件')
  assert.equal(sizeLabel({bytes:3072,files:1,partial:false}),'3 KB · 1 个文件')
  assert.equal(sizeLabel({bytes:2**20*1.5,files:1200,partial:true}),'部分统计 · 1.5 MB · 1,200 个文件')
})
