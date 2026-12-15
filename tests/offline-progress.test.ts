import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import {offlineControls} from '../server/offline-controls.ts'
import {progressControls} from '../web/offline-progress.ts'
import {progressStorage} from '../web/offline-storage.ts'

const scope = 'b'.repeat(64)
const pathname = '/study.html'
const example = '[["中文任务"],"已完成"]'

function setup(t: TestContext, {saved = '', blocked = false} = {}) {
  const records = new Map<string, string>()
  const data = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key),
  }
  const storage = progressStorage(scope, pathname, () => data)
  if (saved) storage.write(saved)
  const actions = {confirm: true, reloads: 0, page: '', download: undefined as Blob | undefined}
  const elements = new Map<string, ReturnType<typeof element>>()
  function element() {
    return {
      textContent: '', hidden: true, open: false, disabled: false, inert: false,
      showModal() { this.open = true }, close() { this.open = false },
      files: [] as File[], onclick() {}, async onchange() {},
    }
  }
  for (const key of ['dialog', 'footer', ...Array.from(offlineControls.matchAll(/ id="([^"]+)"/g), m => '#' + m[1])]) {
    elements.set(key, element())
  }
  function find(key: string) {
    const el = elements.get(key)
    assert.ok(el, key)
    return el
  }
  function install(key: string, value: unknown) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, {value, configurable: true})
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  install('window', {confirm: () => actions.confirm})
  install('document', {querySelector: find, createElement: () => ({click() {}})})
  install('location', {pathname, reload() { actions.reloads++ }})
  install('localStorage', blocked ? {getItem() { throw Error('禁止存储') }} : data)
  t.mock.timers.enable({apis: ['setTimeout']})
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => { actions.download = blob; return 'blob:test' })
  const controls = progressControls(scope, async progress => {
    if (progress === '[false]') throw Error('组件不能恢复')
    const page = progress ?? '[[],"全部"]'
    return {progress: page, show: () => { actions.page = page }}
  })
  async function restore(text: string) {
    const input = find('#file')
    input.files = [new File([text], '进度.json')]
    await input.onchange()
    assert.equal(find('dialog').inert, false)
  }
  return {controls, find, storage, actions, restore}
}

test('初次打开不写存储，成功交互后可导出备份，清空需本人确认', async t => {
  const {controls, find, storage, actions} = setup(t)
  await controls.open()
  assert.equal(find('footer').hidden, false)
  assert.equal(storage.read().status, 'empty')
  controls.pending(true)
  assert.equal(find('#manage').disabled, true)
  controls.report(example)
  controls.pending(false)
  assert.deepEqual(storage.read(), {status: 'saved', progress: example})
  find('#manage').onclick()
  find('#backup').onclick()
  assert.ok(actions.download)
  assert.equal(storage.parseBackup(await actions.download.text()), example)
  actions.confirm = false
  find('#reset').onclick()
  assert.equal(actions.reloads, 0)
  assert.equal(storage.read().status, 'saved')
  actions.confirm = true
  find('#reset').onclick()
  assert.equal(actions.reloads, 1)
  assert.equal(storage.read().status, 'empty')
})

test('导入依次核对格式、用户确认、新页面首屏，失败或取消都不覆盖当前进度', async t => {
  const {controls, find, storage, actions, restore} = setup(t, {saved: example})
  await controls.open()
  assert.match(find('#save-state').textContent, /已恢复/)
  find('#manage').onclick()
  await restore('invalid')
  assert.match(find('#feedback').textContent, /版本不同/)
  await restore(storage.backup('[false]'))
  assert.match(find('#feedback').textContent, /当前进度已保留/)
  const valid = storage.backup('[[],"未完成"]')
  actions.confirm = false
  await restore(valid)
  assert.equal(actions.page, example)
  assert.deepEqual(storage.read(), {status: 'saved', progress: example})
  actions.confirm = true
  await restore(valid)
  assert.equal(actions.page, '[[],"未完成"]')
  assert.deepEqual(storage.read(), {status: 'saved', progress: actions.page})
})

test('恢复失败时回到初始页，后续交互不覆盖旧记录', async t => {
  const {controls, find, actions, storage} = setup(t, {saved: '[false]'})
  await controls.open()
  assert.equal(actions.page, '[[],"全部"]')
  controls.report(example)
  assert.match(find('#save-state').textContent, /暂停自动保存/)
  assert.deepEqual(storage.read(), {status: 'saved', progress: '[false]'})
})

test('浏览器封锁存储时仍可手动备份和恢复，不支持保存的状态有明确提示', async t => {
  const {controls, find, actions, storage, restore} = setup(t, {blocked: true})
  await controls.open()
  find('#manage').onclick()
  await restore(storage.backup(example))
  assert.equal(actions.page, example)
  assert.match(find('#feedback').textContent, /手动导出备份/)
  find('#backup').onclick()
  assert.ok(actions.download)
  assert.equal(storage.parseBackup(await actions.download.text()), example)
  assert.equal(storage.read().status, 'empty')
  controls.report(null)
  assert.equal(find('#backup').disabled, true)
  assert.match(find('#save-state').textContent, /无法保存/)
})
