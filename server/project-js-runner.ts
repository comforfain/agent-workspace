import {Worker} from 'node:worker_threads'

export type PageTestStatus = 'pass' | 'fail' | 'unknown'
export type PageTestResults = {progress: PageTestStatus; staleList: PageTestStatus}

function unavailable(): PageTestResults {
  return {progress:'unknown', staleList:'unknown'}
}

// 执行器只接收用户确认过的页面和测试脚本。工作线程拿不到项目路径或 Python 补测包。
export async function runPageTests(html: string, script: string, signal: AbortSignal): Promise<PageTestResults> {
  signal.throwIfAborted()
  if (!html || !script || Buffer.byteLength(html) > 1024 * 1024 || Buffer.byteLength(script) > 64 * 1024 ||
      html.includes('\0') || script.includes('\0')) return unavailable()
  const worker = new Worker(new URL('./project-js-worker.ts', import.meta.url), {
    workerData:{html,script}, execArgv:[], env:{},
    resourceLimits:{maxOldGenerationSizeMb:96, maxYoungGenerationSizeMb:16},
  })
  const result = Promise.withResolvers<PageTestResults>()
  const stop = () => result.resolve(unavailable())
  const timer = setTimeout(stop, 5000)
  const valid = (status: unknown): PageTestStatus => status === 'pass' || status === 'fail' ? status : 'unknown'
  worker.once('message', value => result.resolve({progress:valid(value?.progress), staleList:valid(value?.staleList)}))
  worker.once('error', stop)
  worker.once('exit', stop)
  signal.addEventListener('abort', stop, {once:true})
  try {
    const checks = await result.promise
    signal.throwIfAborted()
    return checks
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    await worker.terminate()
  }
}
