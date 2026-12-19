import assert from 'node:assert/strict'
import test from 'node:test'
import {Children, createElement, isValidElement, type ReactNode} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {AgentInfo, AgentSelection} from '../shared/agents.ts'
import type {Session} from '../web/api.ts'
import {chatModelState, chatModelsKey, readChatModelPreferences, saveChatModel, switchChat} from '../web/chat-model-preferences.ts'
import {loadComponent} from './render-component.ts'

const {ChatModels} = await loadComponent<typeof import('../web/chat-models.tsx')>('web/chat-models.tsx')
const agent: AgentInfo = {
  id: 'codex', name: 'Codex', installed: true, version: '1',
  capabilities: {readOnly:true, write:true, cancellation:true, resume:true, streaming:true, usage:true, interactiveApproval:false},
  defaultModel: {model:'base', reasoningEffort:'low'},
  models: [{model:'base', efforts:['low','high']}, {model:'other', efforts:['medium']}, {model:'fixed', efforts:[]}],
}
const A = {agentId:'codex', model:'base', reasoningEffort:'high'}
const B = {agentId:'codex', model:'other', reasoningEffort:'medium'}
const props: Parameters<typeof ChatModels>[0] = {
  agent, active:'A', choices:{A,B}, busy:false, running:false, inCopy:false, select() {}, update() {},
}

test('双人模式两行都参与，不可切走对话，未手选的 B 显示任务推荐且手选优先', () => {
  const render = (mode:'pair'|'compare'|'discussion', choices = {A} as typeof props.choices) =>
    renderToStaticMarkup(createElement(ChatModels,{...props, mode, choices, recommendedB:mode === 'discussion' ? undefined : B}))
  for (const mode of ['pair','compare','discussion'] as const) {
    const html = render(mode)
    assert.equal(html.match(/data-active="true"/g)?.length,2)
    assert.equal(html.match(/<select /g)?.length,4)
    assert.doesNotMatch(html, /chat-recipient|type="submit"/)
  }
  assert.match(render('pair'), /<b>A<\/b>修改.*<b>B<\/b>检查.*跟随推荐.*other.*思考 · 中/)
  assert.match(render('compare'), /<b>A<\/b>方案一.*<b>B<\/b>方案二/)
  assert.match(render('pair',{A,B:A}), /Codex B 模型.*value="base" selected="".*思考 · 高/)
  assert.match(render('discussion'), /<b>A<\/b>分析.*<b>B<\/b>补充.*思考 · 低/)
})

test('聊天区同时列出两位助手，模型、强度和收件人分别可选，不会误提交表单', () => {
  const html = renderToStaticMarkup(createElement(ChatModels, props))
  assert.match(html, /type="button"[^>]+aria-pressed="true"[^>]+>Codex A/)
  assert.match(html, /type="button"[^>]+aria-pressed="false"[^>]+>Codex B/)
  assert.match(html, /Codex A 模型.*value="base" selected="".*Codex A 思考强度.*value="high" selected=""/)
  assert.match(html, /Codex B 模型.*value="other" selected="".*Codex B 思考强度.*value="medium" selected=""/)
  assert.doesNotMatch(html, /type="submit"/)
  const locked = renderToStaticMarkup(createElement(ChatModels, {...props, running:true, inCopy:true}))
  assert.match(locked, /aria-label="Codex A 模型"[^>]+disabled=""/)
  assert.match(locked, /aria-pressed="false"[^>]+disabled=""[^>]+>Codex B/)
  assert.doesNotMatch(locked, /aria-label="Codex B 模型"[^>]+disabled=""/)
})

test('直接调整默认型号的强度会指定该型号，换型号清除不支持的强度，恢复默认只清除自己', () => {
  const changes: [string, AgentSelection | undefined][] = []
  const tree = ChatModels({...props, choices:{B}, select:()=>assert.fail('改模型不切对话'),
    update:(slot, choice)=>changes.push([slot, choice])})
  type Field = {children?:ReactNode; 'aria-label'?:string; onChange?:(event:{target:{value:string}})=>void}
  const fields = new Map<string, Field>()
  function visit(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<Field>(child)) return
      if (child.type === 'select') fields.set(child.props['aria-label']!,child.props)
      visit(child.props.children)
    })
  }
  visit(tree)
  fields.get('Codex A 思考强度')!.onChange!({target:{value:'high'}})
  fields.get('Codex B 模型')!.onChange!({target:{value:'fixed'}})
  fields.get('Codex B 模型')!.onChange!({target:{value:''}})
  assert.deepEqual(changes, [['A', A], ['B',{agentId:'codex',model:'fixed'}], ['B',undefined]])
})

test('不把过期的手选模型或档位偷偷换成默认值，缺少目录不影响原有默认提问', () => {
  const blocked = {...agent, unavailableModels:['base']}
  assert.match(chatModelState(blocked).problem, /账号/)
  assert.deepEqual(chatModelState(blocked, B).models.map(item => item.model), ['other','fixed'])
  assert.equal(chatModelState(blocked, B).problem, '')
  assert.match(chatModelState(agent, {...A,reasoningEffort:'max'}).problem, /思考强度/)
  assert.match(chatModelState(agent, {...A,agentId:'old'}).problem, /不可用/)
  assert.match(chatModelState({...agent,models:[]}, A).problem, /不可用/)
  assert.equal(chatModelState({...agent,models:[]}).problem, '')
  assert.equal(chatModelState(agent).effort,'low')
  assert.equal(chatModelState(agent, {agentId:agent.id, model:'other'}).effort, undefined)
})

test('独立保存 A 和 B，只保留选择字段，存储被禁用时本页仍能沿用', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,'localStorage')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'localStorage',previous)
    else Reflect.deleteProperty(globalThis,'localStorage')
  })
  const store = new Map<string,string>([[chatModelsKey,'invalid']])
  let blocked = false
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem:(key:string) => store.get(key),
    setItem(key:string, value:string) { if (blocked) throw new Error('禁用存储'); store.set(key,value) },
  }})
  assert.deepEqual(readChatModelPreferences(), {})
  store.set(chatModelsKey,JSON.stringify({A:{...A,cwd:'ignored'},C:B}))
  assert.deepEqual(saveChatModel('B', B), {A,B})
  assert.deepEqual(JSON.parse(store.get(chatModelsKey)!), {A,B})
  saveChatModel('A')
  assert.deepEqual(readChatModelPreferences(), {B})
  blocked = true
  saveChatModel('A', A)
  assert.deepEqual(readChatModelPreferences(), {A,B})
  blocked = false
  saveChatModel('A')
  saveChatModel('B')
})

test('从 A 切到独立的 B 再回来，只接回原来的 A，不能串到其他项目或任务副本', () => {
  const a: Session = {id:'a', projectId:'p', slot:'A', title:'会话', createdAt:'', updatedAt:'', nativeSessionId:null, status:'idle'}
  const b: Session = {...a,id:'b',slot:'B'}
  const start = {projectId:'p',sessionId:'a'}
  const draft = switchChat(start, [a,b], 'B')
  assert.deepEqual(draft, {projectId:'p',sessionId:null,slot:'B',partnerId:'a'})
  assert.equal(switchChat(draft, [a,b], 'A').sessionId,'a')
  const back = switchChat({...draft, sessionId:'b'}, [a,b], 'A')
  assert.equal(back.sessionId,'a')
  assert.equal(switchChat(back, [a,b], 'B').sessionId,'b')
  assert.equal(switchChat(back, [a,{...b,projectId:'other'}], 'B').sessionId,null)
  assert.equal(switchChat(back, [a,{...b,workspacePath:'copy'}], 'B').sessionId,null)
  assert.deepEqual(switchChat(start, [{...a,workspacePath:'copy'}], 'B'),start)
})
