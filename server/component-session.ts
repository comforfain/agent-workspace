import { Worker } from 'node:worker_threads'
import type { ComponentAction, ComponentFrame } from '../shared/preview.ts'
import type { ComponentSource } from './component-source.ts'
import { httpError } from './http-input.ts'

export function parseComponentAction(input: unknown): ComponentAction | null {
  if (input === null) return null
  const action = input as Partial<ComponentAction>
  const bad = () => httpError(400, '请提供有效的预览动作。')
  if (!action || !Number.isSafeInteger(action.id) || action.id! < 1 || action.id! > 10000000) throw bad()
  const count = Object.keys(action).length
  if (count === 2 && action.type === 'click') return {type: 'click', id: action.id!}
  if (count === 3 && action.type === 'change') {
    if (typeof action.value === 'string' && action.value.length <= 1024) return {type: 'change', id: action.id!, value: action.value}
    if (typeof action.checked === 'boolean') return {type: 'change', id: action.id!, checked: action.checked}
  }
  throw bad()
}

export class ComponentSession {
  private worker?: Worker
  private source: ComponentSource
  private revision = 0
  private pending?: (result: {html?: string; error?: string}) => void
  private stopped = false
  constructor(source: ComponentSource) { this.source = source }
  get busy() { return !!this.pending }
  get closed() { return this.stopped }

  async render(revision: number, action: ComponentAction | null): Promise<ComponentFrame> {
    if (this.stopped || this.pending || revision !== this.revision || (revision === 0) !== (action === null)) {
      throw httpError(409, '页面已变化，请重新读取预览。')
    }
    const input = parseComponentAction(action)
    if (!this.worker) {
      this.worker = new Worker(new URL('./component-worker.ts', import.meta.url), {
        workerData: this.source, execArgv: [], env: {},
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      })
      this.worker.on('message', value => this.pending?.(value))
      this.worker.on('error', () => this.pending?.({error: '组件预览超出运行限制，已停止。'}))
      this.worker.on('exit', () => {
        this.stopped = true
        this.pending?.({error: '组件预览已停止。'})
      })
    }
    // 同一版一次只接受一个动作。客户端即使重复发送也不会误改两次状态。
    const request = Promise.withResolvers<ComponentFrame>()
    const timer = setTimeout(() => this.pending?.({error: '组件预览超时，已停止。'}), revision ? 2000 : 8000)
    this.pending = result => {
      clearTimeout(timer)
      this.pending = undefined
      if (result.error || typeof result.html !== 'string') {
        void this.close()
        request.reject(httpError(409, result.error || '组件返回了无效的预览。'))
      } else request.resolve({revision: ++this.revision, html: result.html})
    }
    this.worker.postMessage(input)
    return request.promise
  }

  async close() {
    if (this.stopped) return
    this.stopped = true
    this.pending?.({error: '预览已结束。'})
    await this.worker?.terminate()
  }
}
