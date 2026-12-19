import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// 只在内存中编译实际组件。复用测试进程的 React，既不监听端口，也不写入 dist。
export async function loadComponent<T>(entryPath: string): Promise<T> {
  const bundle = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent',
    build: {
      ssr: entryPath, write: false,
      // data URL 没有可用于解析同目录共享块的路径，组件测试在内存中合并为单个模块。
      rolldownOptions: { output: { format: 'esm', codeSplitting: false, paths: id => import.meta.resolve(id) } },
    },
  })
  assert.ok('output' in bundle)
  const entry = bundle.output.find(item => item.type === 'chunk' && item.isEntry)
  assert.ok(entry?.type === 'chunk')
  return import('data:text/javascript;base64,' + Buffer.from(entry.code).toString('base64'))
}
