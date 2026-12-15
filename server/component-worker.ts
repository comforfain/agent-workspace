import { parentPort, workerData } from 'node:worker_threads'
import { getQuickJS } from 'quickjs-emscripten'
import type { ComponentAction } from '../shared/preview.ts'
import { componentBundle, reactLibraries } from './component-bundle.ts'
import { componentEngine } from './component-engine.ts'

async function boot() {
  const source = componentBundle(workerData)
  const libraries = reactLibraries()
  const engine = await getQuickJS()
  const render = componentEngine(engine, source, libraries)
  parentPort!.on('message', (action: ComponentAction | null) => parentPort!.postMessage(render(action)))
}

boot().catch(reason => {
  parentPort!.postMessage({error: reason instanceof Error && /^(?:无法|组件)/.test(reason.message)
    ? reason.message.slice(0, 160) : '无法初始化 React 预览。'})
})
