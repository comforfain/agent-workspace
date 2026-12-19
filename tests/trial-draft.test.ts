import assert from 'node:assert/strict'
import {test, type TestContext} from 'node:test'
import {readTrialDraft, saveTrialDraft, trialDetailLimit, type TrialNote} from '../web/trial-draft.ts'
import {loadComponent} from './render-component.ts'

const {reviewKey} = await loadComponent<typeof import('../web/result-review.tsx')>('web/result-review.tsx')
const base = {taskId:'task',mode:'competition' as const,candidateId:'candidate-A',executionId:'run-A',snapshotHash:'snapshot'}
const a = reviewKey('A',base)
const b = reviewKey('B',{...base,candidateId:'candidate-B',executionId:'run-B'})
const issue:TrialNote = {outcome:'issue',detail:'清空筛选后，\n列表仍是空的。'}
const ok:TrialNote = {outcome:'ok'}
const read = (version:string) => readTrialDraft('project',version)
const save = (version:string,note?:TrialNote) => saveTrialDraft('project',version,note)

function tab(t:TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')
  t.after(()=>{
    if (original) Object.defineProperty(globalThis,'sessionStorage',original)
    else Reflect.deleteProperty(globalThis,'sessionStorage')
  })
  const data = new Map<string,string>()
  const storage = {
    getItem:(id:string) => data.get(id) ?? null,
    setItem:(id:string,raw:string) => {data.set(id,raw)},
    removeItem:(id:string) => {data.delete(id)},
  }
  Object.defineProperty(globalThis,'sessionStorage',{value:storage,configurable:true})
  return {data,storage}
}

test('刷新、切换任务、调整 A/B 顺序后分别恢复，只清除对应版本',t=>{
  const {data}=tab(t)
  assert.deepEqual(read(a),{})
  assert.deepEqual(save(a,ok),{note:ok,persistence:'saved'})
  assert.deepEqual(save(b,issue),{note:issue,persistence:'saved'})
  assert.deepEqual([b,a].map(read),[{note:issue,persistence:'restored'},{note:ok,persistence:'restored'}])
  assert.deepEqual(readTrialDraft('other',a),{})
  assert.deepEqual(read(reviewKey('B',base)),{})
  for(const change of [{taskId:'other'},{mode:'pair' as const},{candidateId:'other'},{executionId:'other'},{snapshotHash:'new'}]) {
    assert.deepEqual(read(reviewKey('A',{...base,...change})),{})
  }
  assert.deepEqual(read(reviewKey('A',base,'merged')),{})
  assert.deepEqual(save(a),{})
  assert.deepEqual(read(a),{})
  assert.deepEqual(read(b).note,issue)
  assert.equal(data.size,1)
  save(b,ok)
  assert.doesNotMatch([...data.values()].join(''),/清空筛选/)
})

test('空白问题保留输入状态，不补写内容，达到字数上限也能原样恢复',t=>{
  tab(t)
  for(const detail of ['', '  ', '字'.repeat(trialDetailLimit), '<strong>只是文字</strong>']) {
    save(a,{outcome:'issue',detail})
    assert.deepEqual(read(a).note,{outcome:'issue',detail})
  }
})

test('跳过错版、残缺、超长或夹带额外字段的反馈，不会混入修复草稿',t=>{
  const {data}=tab(t)
  save(a,issue)
  const [id]=data.keys()
  const raw=data.get(id)!
  save(b,ok)
  const keyB=[...data.keys()].find(key=>key!==id)!
  data.set(keyB,raw)
  assert.deepEqual(read(b),{persistence:'invalid'})
  const badNotes=[null,{}, {outcome:'ok',detail:'旧内容'}, {outcome:'issue',detail:5},
    {...issue,detail:'字'.repeat(trialDetailLimit+1)}, {...issue,confirm:true}, {...issue,detail:'\0'}]
  for(const text of ['{','null','x'.repeat(8193),...badNotes.map(note=>JSON.stringify({id,note}))]) {
    data.set(id,text)
    assert.deepEqual(read(a),{persistence:'invalid'})
  }
  save(a,issue)
  assert.deepEqual(read(a).note,issue)
})

test('浏览器阻止访问时仍能输入，空间用尽不会恢复上一次的旧内容',t=>{
  const {storage}=tab(t)
  save(a,ok)
  save(b,ok)
  const blocked=()=>{throw Error('不可用')}
  storage.setItem=blocked
  assert.deepEqual(save(b,issue),{note:issue,persistence:'unavailable'})
  assert.deepEqual(read(b),{})
  assert.deepEqual(read(a).note,ok)
  storage.removeItem=blocked
  assert.deepEqual(save(a),{persistence:'clear-failed'})
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get:blocked})
  assert.deepEqual(read(b),{persistence:'unavailable'})
  assert.deepEqual(save(b,issue),{note:issue,persistence:'unavailable'})
})
