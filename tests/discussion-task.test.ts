import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {RunEvent, Session} from '../web/api.ts'
import {chatSource, sourceKey} from '../web/chat-task.ts'
import {completedDiscussions, discussionSource, readDiscussionTask, rememberDiscussionTask} from '../web/discussion-task.ts'
import {loadComponent} from './render-component.ts'

const project={id:'p',name:'项目',path:'D:\\demo'}
const session:Session={id:'s',projectId:'p',slot:'B',title:'讨论',status:'succeeded',nativeSessionId:null,createdAt:'',updatedAt:''}
const when='2026-12-15T12:00:00Z'
function round(start=1,runId='discussion:one'):RunEvent[] {
  let id=start
  const event=(kind:RunEvent['kind'],text:string,slot?:RunEvent['slot'])=>({id:id++,sessionId:session.id,runId,kind,text,createdAt:when,slot})
  return [event('user','给任务列表加筛选'),event('info','A 正在分析问题','A'),event('tool','私有命令','A'),
    event('assistant','建议保留原来的添加功能。','A'),event('info','B 正在核对和补充','B'),
    event('assistant','验证清空筛选后显示全部任务。','B'),event('info','本轮执行完成。')]
}
test('逐轮识别已完成的讨论，来源固定在发起讨论时的问题，不混入其他聊天或工具记录',()=>{
  const one=round(),two=round(11,'discussion:two')
  const events=[...one,...round(21,'solo'),...two,...round(31,'discussion:three').slice(0,-1)]
  const good=completedDiscussions(events,session.id)
  assert.deepEqual([...good.keys()],[7,17])
  const source=discussionSource(project,session,good.get(7)!)
  assert.ok(source?.discussion)
  assert.equal(source.text,one[0].text)
  assert.equal(source.messageId,1)
  assert.equal(source.draftKey,session.id)
  assert.deepEqual(new Set(source.discussion.items.map(x=>x.slot)),new Set(['A','B']))
  assert.doesNotMatch(JSON.stringify(source),/私有命令|B 正在核对|discussion:two/)
  assert.notEqual(sourceKey(source),sourceKey(discussionSource(project,session,good.get(17)!)!))
  const plain=chatSource(project,session.id,'',session,one)!
  assert.ok(plain)
  assert.notEqual(sourceKey(source),sourceKey(plain))
  assert.equal(plain.discussion,undefined)
  assert.equal(discussionSource(project,{...session,workspacePath:'elsewhere'},good.get(7)!),undefined)
  assert.equal(discussionSource(project,{...session,projectId:'other'},good.get(7)!),undefined)
  assert.equal(discussionSource(project,{...session,id:'other'},good.get(7)!),undefined)
})

test('单聊、缺一方、取消、错序及模型伪装的结束信息不能开启讨论转任务',()=>{
  const events=round()
  for (const list of [
    round(1,'ordinary'),events.slice(1),events.slice(0,-1),events.filter(e=>e.slot!=='A'),events.filter(e=>e.slot!=='B'),
    events.map(e=>e.id===6?{...e,sessionId:'other'}:e),
    events.map(e=>e.id===7?{...e,slot:'B' as const}:e),
    events.map(e=>e.id===7?{...e,text:'本轮执行已取消。'}:e),
    events.map(e=>e.id===7?{...e,kind:'error' as const}:e),
    events.map(e=>e.id===4?{...e,kind:'tool' as const}:e),
    events.map(e=>e.id===4?{...e,slot:'B' as const}:e.id===6?{...e,slot:'A' as const}:e),
  ]) assert.equal(completedDiscussions(list,session.id).size,0)
})

test('任务关联按项目和讨论轮区分，存储关闭时也能返回同一任务',()=>{
  const item=completedDiscussions(round(1,'discussion:stored'),session.id).get(7)!
  const source=discussionSource(project,session,item)!
  assert.equal(readDiscussionTask(project.id,item),undefined)
  rememberDiscussionTask(source,'task-id')
  assert.equal(readDiscussionTask(project.id,item),'task-id')
  assert.equal(readDiscussionTask('other',item),undefined)
  assert.equal(readDiscussionTask(project.id,completedDiscussions(round(),session.id).get(7)!),undefined)
})

test('讨论入口紧跟对应回复，回到聊天能打开已建任务，普通会话和项目副本不展示入口',async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')
  const values=new Map<string,string>()
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),
  }})
  t.after(()=>{
    if(previous) Object.defineProperty(globalThis,'sessionStorage',previous)
    else Reflect.deleteProperty(globalThis,'sessionStorage')
  })
  const {Timeline}=await loadComponent<typeof import('../web/panels.tsx')>('web/panels.tsx')
  const first=round(1,'discussion:shown'), last=round(11,'discussion:pending')
  const stop=()=>assert.fail('渲染不能打开或创建任务')
  function show(events:RunEvent[],owner=session){
    return renderToStaticMarkup(createElement(Timeline,{events,slot:'B',discussion:{
      project,session:owner,disabled:false,prepare:stop,open:stop,
    }}))
  }
  const html=show([...first,...last.slice(0,-1)])
  assert.equal(html.match(/整理成任务/g)?.length,1)
  assert.match(html,/验证清空筛选.*整理成任务.*给任务列表加筛选/s)
  assert.doesNotMatch(show(first,{...session,workspacePath:'copy'}),/整理成任务/)
  assert.doesNotMatch(show(round(1,'solo')), /整理成任务/)
  const entry=completedDiscussions(first,session.id).get(7)!
  rememberDiscussionTask(discussionSource(project,session,entry)!,'existing')
  assert.deepEqual([...values.values()],['existing'])
  assert.doesNotMatch([...values.keys()].join(''),/任务列表|清空筛选/)
  assert.match(show(first),/查看已建任务/)
  assert.doesNotMatch(show(first),/整理成任务/)
})

test('打开任务草稿只预填本轮原话，两人的回复保持为可选文本，不触发执行',async()=>{
  const {CreateTask}=await loadComponent<typeof import('../web/tasks.tsx')>('web/tasks.tsx')
  const stop=()=>assert.fail('渲染草稿不应调用创建或关闭')
  const entry=completedDiscussions(round(),session.id).get(7)!
  const source=discussionSource(project,session,entry)!
  const html=renderToStaticMarkup(createElement(CreateTask,{project,onCreated:stop,chat:{source,close:stop}}))
  assert.match(html,/带入这轮讨论的原问题.*<textarea[^>]*>给任务列表加筛选<\/textarea>.*选用讨论建议.*加入需求.*加入检查要求/s)
  assert.match(html,/A 分析.*建议保留原来的添加功能.*B 补充.*验证清空筛选后显示全部任务/s)
  assert.doesNotMatch(html,/私有命令|不会带入助手回复|确认并开始|确认让两人/)
  const fields=[...html.matchAll(/<textarea[^>]*>(.*?)<\/textarea>/gs)].map(match=>match[1])
  assert.equal(fields.length,2)
  assert.doesNotMatch(fields.join(''),/建议保留|清空筛选/)
})
