import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

test('首页只加载工作台所需模块，按需加载的任务页、试用和运行设置资源齐全', { timeout: 60_000 }, async () => {
  const bundle = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    build: { write: false, emptyOutDir: false },
  })
  assert.ok('output' in bundle)
  const files = new Map(bundle.output.map(file => [file.fileName, file] as const))
  function asset(name: string) {
    const file = files.get(name)
    assert.ok(file?.type === 'asset' && file.source.length, '缺少有效资源 ' + name)
    return file.source
  }

  // HTML 中的模块预加载也会产生首屏请求，共享块还可能再次静态引用入口。
  const html = Buffer.from(asset('index.html')).toString()
  const links = [...html.matchAll(/(?:src|href)=["']\/?([^"']+\.(?:js|css))["']/g)].map(match => match[1])
  const styles = new Set(links.filter(name => name.endsWith('.css')))
  for (const name of styles) asset(name)

  function reachable(includeDynamic: boolean, roots = links) {
    const queue = new Set(roots.filter(name => name.endsWith('.js')))
    const scripts: string[] = []
    const modules = new Map<string, string>()
    const css = new Set<string>()
    const assets = new Set<string>()
    for (const name of queue) {
      const chunk = files.get(name)
      assert.ok(chunk?.type === 'chunk' && chunk.code.length, '缺少脚本 ' + name)
      scripts.push(chunk.code)
      for (const id of Object.keys(chunk.modules)) modules.set(id.replaceAll('\\', '/'), name)
      for (const ref of chunk.imports) queue.add(ref)
      if (includeDynamic) for (const ref of chunk.dynamicImports) queue.add(ref)
      const { viteMetadata } = chunk
      assert.ok(viteMetadata, '缺少构建资源清单 ' + name)
      for (const ref of viteMetadata.importedCss) css.add(ref)
      for (const ref of viteMetadata.importedAssets) assets.add(ref)
    }
    for (const name of [...css, ...assets]) asset(name)
    return {
      css, assets, scripts,
      chunkFor: (path: string) => [...modules].find(([id]) => id.endsWith('/web/' + path))?.[1],
    }
  }

  const initial = reachable(false)
  const complete = reachable(true)
  assert.ok(initial.chunkFor('main.tsx'), '未找到首页入口')
  const deferred = ['task-detail.tsx', 'preview.tsx', 'trial-session.ts', 'project-run-dialog.tsx']
  assert.deepEqual(deferred.filter(path => initial.chunkFor(path)), [], '首页静态加载了按需模块')
  for (const path of deferred) assert.ok(complete.chunkFor(path), '无法从首页按需加载 ' + path)
  const detail = complete.chunkFor('task-detail.tsx')
  assert.ok(detail)
  const filesOnly = reachable(false, [detail])
  assert.ok(filesOnly.chunkFor('preview-entry.tsx'), '文件任务仍需核对方案版本')
  assert.equal(filesOnly.chunkFor('preview.tsx'), undefined, '文件任务提前加载了网页预览')
  for (const name of initial.css) assert.ok(styles.has(name), '首页未引用样式 ' + name)
  const delayed = [...complete.css].filter(name => !initial.css.has(name))
  assert.ok(delayed.length, '缺少按需加载的样式')
  for (const name of delayed) {
    assert.ok(!styles.has(name), '首页提前加载了样式 ' + name)
    assert.ok(complete.scripts.some(code => code.includes(name)), '脚本未引用按需样式 ' + name)
  }

  // Worker 由 Vite 作为资源输出，内部引用的 wasm 不在入口脚本的 imports 中。
  const worker = [...complete.assets].find(name => /^assets\/trial-worker-[\w-]+\.js$/.test(name))
  const trial = files.get(complete.chunkFor('trial-session.ts') ?? '')
  assert.ok(worker && trial?.type === 'chunk' && trial.code.includes(worker), '网页试用缺少可用的 Worker')
  const code = Buffer.from(asset(worker)).toString()
  const wasm = [...files.keys()].find(name => name.endsWith('.wasm') && code.includes(name))
  assert.ok(wasm && WebAssembly.validate(Buffer.from(asset(wasm))), '试用 Worker 缺少有效的 WebAssembly 文件')
})
