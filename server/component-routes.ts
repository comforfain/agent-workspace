import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PreviewSource } from '../shared/preview.ts'
import { interactiveExamples, previewExamples } from '../web/preview-examples.ts'
import { checkComponent } from './automatic-check.ts'
import type { ComponentSource } from './component-source.ts'
import { ComponentSession, parseComponentAction } from './component-session.ts'
import { httpError } from './http-input.ts'

type Entry = { slot: string; source: ComponentSource; session: ComponentSession; active: boolean; used: number }
const idleTime = 3 * 60_000
const expired = () => httpError(409, '交互预览已结束，请重新读取页面。')

export function registerComponentPreviews(app: FastifyInstance) {
  // 来源只接受工作台校验过的快照或内置示例，接口不接受浏览器上传的 JS。
  const records = new Map<string, Entry>()
  const checks = new Map<AbortController, { items: Entry[]; done: Promise<unknown> }>()
  let closing = false
  async function discard(id: string) {
    const entry = records.get(id)
    records.delete(id)
    if (entry) for (const [controller, job] of checks) {
      if (job.items.includes(entry)) controller.abort(expired())
    }
    await entry?.session.close()
  }
  function oldest(inactiveOnly: boolean) {
    return [...records].filter(([, item]) => !item.session.busy && !(inactiveOnly && item.active)
      && ![...checks.values()].some(job => job.items.includes(item)))
      .sort((a,b) => a[1].used - b[1].used)[0]?.[0]
  }
  const timer = setInterval(() => {
    for (const [id, item] of records) {
      if (item.session.closed || Date.now() - item.used > idleTime) void discard(id)
    }
  }, 15000)
  timer.unref()

  function attach(source: PreviewSource, component?: ComponentSource): PreviewSource {
    if (!component || closing) return source
    if (records.size >= 16) {
      const first = oldest(true)
      if (!first) throw httpError(409, '打开的页面太多，请先关闭其他预览。')
      void discard(first)
    }
    const componentId = randomUUID()
    records.set(componentId, {slot: source.slot, source: component, session: new ComponentSession(component), used: Date.now(), active: false})
    return {...source, componentId, componentEntry: component.entry, componentStyles: Object.values(component.styles).join('\n')}
  }

  app.get('/api/preview/examples', async () => ({
    items: interactiveExamples.map(({slot, source, css}, index) => attach({
      slot, candidateId: slot, executionId: slot, entry: 'preview.html', html: previewExamples[index].html,
      images: {}, styles: {}, snapshotHash: '',
    }, {entry: 'App.tsx', modules: {'App.tsx': source}, imports: {'App.tsx': {}}, styles: {'app.css': css}})),
  }))

  type Route = {Params: {id: string}}
  // 只试用服务端已绑定的组件副本，不读取或更改用户在预览中填写的内容。
  app.post('/api/preview/check', async (request, reply) => {
    const body = request.body as { confirmCheck?: unknown; componentIds?: unknown } | null
    const ids = body?.componentIds
    if (body?.confirmCheck !== true || Object.keys(body).length !== 2 || !Array.isArray(ids)
      || !ids.length || ids.length > 3 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
      throw httpError(400, '请确认要在本机试用的页面。')
    }
    const items = ids.map(id => {
      const item = records.get(id)
      if (closing || !item || item.session.closed || Date.now() - item.used > idleTime) throw expired()
      return item
    })
    if (checks.size >= 2 || [...checks.values()].some(job => job.items.some(item => items.includes(item)))) {
      throw httpError(409, '页面正在检查中，请稍后再试。')
    }
    const controller = new AbortController()
    const stop = () => controller.abort(expired())
    request.raw.once('aborted', stop)
    reply.raw.once('close', stop)
    const done = (async () => {
      if (request.raw.aborted || reply.raw.destroyed) stop()
      const results = []
      for (const item of items) {
        item.used = Date.now()
        results.push({ slot: item.slot, ...await checkComponent(item.source, controller.signal) })
      }
      controller.signal.throwIfAborted()
      return { checks: results }
    })()
    checks.set(controller, { items, done })
    try { return await done }
    finally {
      checks.delete(controller)
      request.raw.off('aborted', stop)
      reply.raw.off('close', stop)
    }
  })
  app.post<Route>('/api/preview/components/:id', async request => {
    const {id} = request.params
    const body = request.body as {revision?: number; action?: unknown}
    if (!body || !Number.isSafeInteger(body.revision) || Object.keys(body).length !== 2) {
      throw httpError(400, '请提供预览版本与交互动作。')
    }
    const action = parseComponentAction(body.action)
    const item = records.get(id)
    if (closing || !item || item.session.closed || Date.now() - item.used > idleTime) throw expired()
    if (!item.active) {
      if (body.revision !== 0 || action) throw expired()
      if ([...records.values()].filter(entry => entry.active).length >= 6) {
        // 保护正在操作的页面，禁止并发请求无限制创建工作线程。
        const victim = [...records].filter(([, entry]) => entry.active && !entry.session.busy)
          .sort((a,b) => a[1].used - b[1].used)[0]
        if (!victim || Date.now() - victim[1].used < 5000) throw httpError(409, '交互预览正忙，请稍后重新读取。')
        void discard(victim[0])
      }
      item.active = true
    }
    item.used = Date.now()
    try { return await item.session.render(body.revision!, action) }
    finally { if (item.session.closed) await discard(id) }
  })
  app.post<Route>('/api/preview/components/:id/close', async request => {
    await discard(request.params.id)
    return {ok: true}
  })
  return {
    attach,
    async close() {
      closing = true
      clearInterval(timer)
      for (const controller of checks.keys()) controller.abort(expired())
      await Promise.allSettled([...checks.values()].map(job => job.done))
      await Promise.all([...records.keys()].map(discard))
    },
  }
}
