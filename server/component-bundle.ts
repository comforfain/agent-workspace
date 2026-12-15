import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import type { ComponentSource } from './component-source.ts'

const resolve = createRequire(import.meta.url).resolve
const reactRoot = dirname(resolve('react/package.json'))
const domRoot = dirname(resolve('react-dom/package.json'))
const schedulerRoot = dirname(createRequire(join(domRoot, 'package.json')).resolve('scheduler/package.json'))

// 只读工作台安装的固定运行库，不搜索候选目录或使用候选的包解析配置。
export function reactLibraries(): string {
  const libraries: [string, string, string][] = [
    ['react', reactRoot, 'react'], ['react/jsx-runtime', reactRoot, 'react-jsx-runtime'],
    ['scheduler', schedulerRoot, 'scheduler'], ['react-dom', domRoot, 'react-dom'],
    ['react-dom/client', domRoot, 'react-dom-client'],
  ]
  const loads = libraries.map(([id, root, name]) => {
    const text = readFileSync(join(root, 'cjs', name + '.production.js'), 'utf8')
    return 'define(' + JSON.stringify(id) + ', function(module, exports, require) {\n' + text + '\n});'
  })
  return '(() => { const libs = Object.create(null); function define(id, load) {' +
    'const mod = {exports:{}}; load(mod, mod.exports, name => libs[name]); libs[id] = mod.exports; }\n' +
    loads.join('\n') + '\nreturn {React:libs.react, ReactDOMClient:libs["react-dom/client"], ReactDOM:libs["react-dom"], jsxRuntime:libs["react/jsx-runtime"]}; })()'
}

// 所有生成的 JS 都是 QuickJS 的输入。Node 只转译语法，不加载或求值项目模块。
export function componentBundle(source: ComponentSource): string {
  const definitions = []
  for (const [id, code] of Object.entries(source.modules)) {
    const result = ts.transpileModule(code, {
      fileName: id, reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true, isolatedModules: true, removeComments: true,
      },
    })
    if (result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) {
      throw new Error('组件语法有误，无法编译 ' + id)
    }
    definitions.push('factories[' + JSON.stringify(id) + '] = function(module,exports,require){\n' + result.outputText + '\n};')
  }
  // 本地导入只在内存清单里解析，缓存先于执行登记以支持普通的循环依赖。
  return '(({React, jsxRuntime}) => {\nconst factories=Object.create(null), cache=Object.create(null);\n' +
    definitions.join('\n') + '\nconst paths = JSON.parse(' + JSON.stringify(JSON.stringify(source.imports)) + ');\n' +
    'function load(id) { if (cache[id]) return cache[id].exports; if (!factories[id]) throw Error("未找到本地组件");' +
    ' const mod=cache[id]={exports:{}}; factories[id](mod,mod.exports,name=>{' +
    ' if(name==="react") return React; if(name==="react/jsx-runtime") return jsxRuntime;' +
    ' if (!paths[id] || !Object.hasOwn(paths[id],name)) throw Error("预览不支持该依赖");' +
    ' const target=paths[id][name]; return target.toLowerCase().endsWith(".css") ? {} : load(target); }); return mod.exports; }\n' +
    'const app=load(' + JSON.stringify(source.entry) + ').default; if (!app) throw Error("入口需要默认导出 React 组件"); return app; })'
}
