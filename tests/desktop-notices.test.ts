import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { desktopMode, setDesktopEnabled, showDesktopNotice } from '../web/desktop-notices.ts'

function browser(t: TestContext) {
  const records = new Map<string, string>()
  const notices: FakeNotice[] = []
  const page = {hidden: false, hasFocus: () => true}
  const calls = {permission: 0, focus: 0, opened: 0}
  class FakeNotice {
    static permission: NotificationPermission = 'default'
    static requestPermission = async (): Promise<NotificationPermission> => {
      calls.permission++
      return FakeNotice.permission = 'granted'
    }
    static fail = false
    title: string
    options: NotificationOptions
    onclick?: () => void
    closed = false
    constructor(title: string, options: NotificationOptions) {
      if (FakeNotice.fail) throw new Error('此平台不支持桌面提醒')
      this.title = title
      this.options = options
      notices.push(this)
    }
    close() { this.closed = true }
  }
  const win = {
    Notification: FakeNotice,
    focus() { calls.focus++ },
    localStorage: {
      getItem(key: string) { return records.get(key) ?? null },
      setItem(key: string, value: string) { records.set(key, value) },
      removeItem(key: string) { records.delete(key) },
    },
  }
  for (const [key, value] of Object.entries({window: win, document: page})) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, {configurable: true, value})
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const show = () => showDesktopNotice(() => { calls.opened++ })
  return {win, page, calls, records, notices, show}
}

test('默认不请求权限，已有浏览器授权也必须主动开启，停用后不再发送', async t => {
  const {win, page, calls, records, show} = browser(t)
  page.hidden = true
  assert.equal(desktopMode(), 'off')
  assert.equal(show(), false)
  win.Notification.permission = 'granted'
  assert.equal(show(), false)
  assert.equal(await setDesktopEnabled(true), 'on')
  assert.equal(records.size, 1)
  assert.equal(show(), true)
  assert.equal(await setDesktopEnabled(false), 'off')
  assert.equal(records.size, 0)
  assert.equal(show(), false)
  assert.equal(calls.permission, 0)
})

test('只在后台或失去焦点时创建通用提醒，使用统一标签并在点击后回到通知列表', async t => {
  const {win, page, calls, notices, show} = browser(t)
  assert.equal(await setDesktopEnabled(true), 'on')
  assert.equal(calls.permission, 1)
  assert.equal(show(), false)
  page.hidden = true
  assert.equal(show(), true)
  page.hidden = false
  page.hasFocus = () => false
  assert.equal(show(), true)
  assert.equal(notices.length, 2)
  for (const notice of notices) {
    assert.equal(notice.title, '协作任务有了新结果')
    assert.deepEqual(notice.options, {body: '点击查看工作台通知。', tag: 'agent-workspace.results'})
  }
  assert.equal(calls.opened, 0)
  notices[0].onclick?.()
  assert.equal(notices[0].closed, true)
  assert.equal(calls.focus, 1)
  assert.equal(calls.opened, 1)
  win.focus = () => { throw new Error() }
  notices[1].close = () => { throw new Error() }
  notices[1].onclick?.()
  assert.equal(calls.opened, 2)
  win.Notification.permission = 'denied'
  assert.equal(desktopMode(), 'blocked')
  assert.equal(show(), false)
})

test('取消或拒绝授权、权限请求异常和缺少通知接口都不写入启用偏好', async t => {
  const {win, records, show} = browser(t)
  win.Notification.requestPermission = async () => 'default'
  assert.equal(await setDesktopEnabled(true), 'off')
  win.Notification.requestPermission = async () => { throw new Error() }
  assert.equal(await setDesktopEnabled(true), 'off')
  win.Notification.requestPermission = async () => win.Notification.permission = 'denied'
  assert.equal(await setDesktopEnabled(true), 'blocked')
  Reflect.deleteProperty(win, 'Notification')
  assert.equal(await setDesktopEnabled(true), 'unsupported')
  assert.equal(show(), false)
  assert.equal(records.size, 0)
})

test('关闭以后迟到的授权不能重新开启', async t => {
  const {win, records} = browser(t)
  const pending = Promise.withResolvers<NotificationPermission>()
  win.Notification.requestPermission = () => pending.promise
  const enabling = setDesktopEnabled(true)
  assert.equal(await setDesktopEnabled(false), 'off')
  win.Notification.permission = 'granted'
  pending.resolve('granted')
  assert.equal(await enabling, 'off')
  assert.equal(records.size, 0)
})

test('存储不可用、构造异常或关闭时写入失败均不会误报发送成功', async t => {
  const {win, page, calls, show} = browser(t)
  page.hidden = true
  const storage = win.localStorage
  const blocked = () => { throw new Error('存储受限') }
  Object.defineProperty(win, 'localStorage', {get: blocked, configurable: true})
  assert.equal(await setDesktopEnabled(true), 'unsupported')
  assert.equal(calls.permission, 0)
  assert.equal(show(), false)
  Object.defineProperty(win, 'localStorage', {value: {...storage, setItem: blocked}, writable: true})
  assert.equal(await setDesktopEnabled(true), 'off')
  assert.equal(show(), false)
  win.localStorage = storage
  assert.equal(await setDesktopEnabled(true), 'on')
  win.Notification.fail = true
  assert.equal(show(), false)
  win.Notification.fail = false
  win.localStorage = {...storage, removeItem: blocked}
  assert.equal(await setDesktopEnabled(false), 'unsupported')
  assert.equal(show(), false)
  win.localStorage = storage
  assert.equal(await setDesktopEnabled(false), 'off')
})
