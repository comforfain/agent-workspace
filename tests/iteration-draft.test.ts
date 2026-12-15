import assert from 'node:assert/strict'
import test from 'node:test'
import type { WebIteration, WebVersions } from '../shared/web-versions.ts'
import {appendRequest, draftKey, locationLine, prepareRequest, readDraft, readTarget, receivedIteration,
  requestLimit, splitRequest, saveDraft, saveTarget} from '../web/iteration-draft.ts'

const target = {kind: '按钮', path: 'main > button:nth-of-type(2)', size: 'desktop', label: '本地文案'} as const

test('点选不能代替修改要求，发送仅附上受限定位信息，复用时去掉历史路径', () => {
  assert.equal(prepareRequest('  ', target), undefined)
  assert.equal(prepareRequest('改大', {...target, path: 'main > button[data-id]'}), undefined)
  const text = '改大\n保留颜色'
  assert.equal(prepareRequest('  ' + text), text)
  const prepared = prepareRequest(text, target)!
  assert.equal(prepared, '【点选位置 · 电脑 · 按钮】main > button:nth-of-type(2)\n' + text)
  assert.equal(prepareRequest(text, {...target, size:'phone'}), undefined)
  assert.equal(splitRequest(prepared.replace('电脑', '手机')).target?.size, 'phone')
  assert.deepEqual(splitRequest(prepared), {text, target: {...target, label: ''}})
  assert.equal(splitRequest('【点选位置 · 手机 · 按钮】#x\n' + text).text, '【点选位置 · 手机 · 按钮】#x\n' + text)
  const exact = '字'.repeat(requestLimit - locationLine(target).length - 1)
  assert.equal(prepareRequest(exact, target)?.length, requestLimit)
  assert.equal(prepareRequest(exact + '字', target), undefined)
})

test('点选位置按采纳版恢复，标签只在内存中，损坏记录不会参与生成', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const cache = new Map<string, string>()
  const key = draftKey('task', 'competition', 'version', 'C')
  try {
    Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: {
      getItem: cache.get.bind(cache), setItem: cache.set.bind(cache), removeItem: cache.delete.bind(cache),
    }})
    saveDraft(key, '保留草稿')
    saveTarget(key, target)
    assert.deepEqual(readTarget(key), {...target, label: ''})
    assert.equal(readTarget(draftKey('task', 'competition', 'version', 'A')), undefined)
    assert.ok(![...cache.values()].join('').includes(target.label))
    for (const damaged of ['{', JSON.stringify(target), JSON.stringify({...target, label: '', size: 'phone'}), JSON.stringify({...target, label: '', path: 'main > #other'})]) {
      cache.set(key + '.target', damaged)
      assert.equal(readTarget(key), undefined)
    }
    saveTarget(key)
    assert.equal(cache.has(key + '.target'), false)
    assert.equal(readDraft(key), '保留草稿')
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
})

test('追加修改要求保留已有文字和换行，重复点击时不堆叠，不截断超长文本', () => {
  assert.equal(appendRequest('', '放大按钮'), '放大按钮')
  assert.equal(appendRequest('保留布局\n', '深色主题'), '保留布局\n深色主题')
  assert.equal(appendRequest('保留布局\n深色主题', '  保留布局 '), '保留布局\n深色主题')
  assert.equal(appendRequest('  原文  ', '新增\n下一行'), '  原文  \n新增\n下一行')
  const exact = '字'.repeat(requestLimit - 2)
  assert.equal(appendRequest(exact, 'A')?.length, requestLimit)
  assert.equal(appendRequest(exact, 'AB'), undefined)
})

test('草稿只属于该任务、轮次、快照和已采纳版，清空后不影响其他版本', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const cache = new Map<string, string>()
  const key = draftKey('t', 'c', 'v', 'A')
  try {
    Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: {
      getItem: cache.get.bind(cache), setItem: cache.set.bind(cache), removeItem: cache.delete.bind(cache),
    }})
    saveDraft(key, '改成深色')
    assert.equal(readDraft(key), '改成深色')
    for (const alternate of [draftKey('t2', 'c', 'v', 'A'), draftKey('t', 'c2', 'v', 'A'),
      draftKey('t', 'c', 'v2', 'A'), draftKey('t', 'c', 'v', 'B')]) assert.equal(readDraft(alternate), '')
    const other = draftKey('t', 'c', 'v', 'B')
    saveDraft(other, '换图标')
    saveDraft(key, '')
    assert.equal(cache.has(key), false)
    assert.equal(readDraft(other), '换图标')
    cache.set(key, 'x'.repeat(requestLimit + 1))
    assert.equal(readDraft(key), '')
    Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, get() { throw new Error('不可用') }})
    assert.equal(readDraft(key), '')
    assert.doesNotThrow(() => saveDraft(key, '纯内存'))
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
})

test('回执丢失后只识别下一条、同一基础版本、同一要求的服务端记录', () => {
  const previous: WebIteration = {id: 'old', number: 1, baseId: 'C', status: 'succeeded', request: '调整手机导航',
    model: 'test', reasoningEffort: 'low', path: 'mock', startedAt: '', finishedAt: '', error: null}
  const state: WebVersions = {revision: 2, adopted: 'C', iterations: [previous]}
  assert.equal(receivedIteration(state, 1, 'C', previous.request), undefined)
  const item = {...previous, id: 'new', number: 2, status: 'running' as const}
  state.iterations.push(item)
  assert.equal(receivedIteration(state, 1, 'A', previous.request), undefined)
  assert.equal(receivedIteration(state, 1, 'C', '改颜色'), undefined)
  assert.equal(receivedIteration(state, 1, 'C', ' 调整手机导航 '), item)
})
