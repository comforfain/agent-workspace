import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import type { CandidateSnapshot } from '../server/competition-diff.ts'
import { readComponentSource } from '../server/component-source.ts'

type Changes = Record<string, string | Buffer | null>
function snapshot(changes: Changes, baseCommit = ''): CandidateSnapshot {
  return { baseCommit, hash: 'snapshot', files: Object.entries(changes).map(([path, value]) => ({
    path, mode: '100644', status: value === null ? 'deleted' : 'modified',
    hash: value === null ? null : 'digest', content: value === null ? null : Buffer.from(value),
  })) }
}

const app = `import { Card } from './cards'
import './global.css'
export default function App() { return <Card /> }`
const card = `import '../card.css'
export function Card() { return <p>原始内容</p> }`

async function fixture(t: TestContext) {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'component-source-'))
  t.after(() => root.remove())
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    '-c', 'user.name=QA', '-c', 'user.email=test@localhost', ...args,
  ], { cwd: root.path, windowsHide: true })).stdout.trim()
  await git('init', '-b', 'main')
  const write = (name: string, value: string) => writeFile(path.join(root.path, name), value)
  await mkdir(path.join(root.path, 'src/cards'), { recursive: true })
  await Promise.all([
    write('.gitignore', 'ignored.jsx\n'), write('src/ignored.jsx', '忽略的内容'),
    write('Preview.tsx', "import 'unsupported'; export default () => <div>无关入口</div>"),
    write('src/App.tsx', app), write('src/cards/index.ts', "export {Card} from './Card.jsx'"),
    write('src/cards/Card.jsx', card), write('src/global.css', 'p { color: red }'),
    write('src/card.css', 'p { color: blue }'), write('src/private.ts', '敏感内容'),
    write('src/vite.config.ts', '配置内容'), write('src/unused.jsx', '无关组件'),
  ])
  await git('add', '--all')
  const oid = await git('rev-parse', ':src/cards/Card.jsx')
  await git('update-index', '--add', '--cacheinfo', '120000,' + oid + ',src/link.jsx')
  await git('commit', '-m', 'base')
  const base = await git('rev-parse', 'HEAD')
  await write('src/cards/Card.jsx', '来自工作区的新内容')
  await git('commit', '-m', 'later', '--', 'src/cards/Card.jsx')
  return (changes: Changes) => readComponentSource(root.path, snapshot(changes, base))
}

test('优先选择显式 Preview 入口，只读取静态依赖，跳过纯类型、注释和字符串', async () => {
  const entry = `import React from 'react'
  import {jsx} from 'react/jsx-runtime'
  import type {Props} from './missing'
  import { type Size } from 'another-package'
  export type {Detail} from './private'
  // import './unused.css'
  const label = "import './unused.css'"
  import Button from './Button.tsx'
  export default () => <Button />`
  const button = "import './button.css'; import './pReViEw.JSX'; export default () => <button>按钮</button>"
  const source = await readComponentSource('', snapshot({
    'App.tsx': '另一个入口', 'preview.ui/App.tsx': '普通入口', 'site/pReViEw.JSX': entry, 'site/Button.tsx': button,
    'site/button.css': 'button {}', 'site/unused.css': '无关样式', 'node_modules/Preview.tsx': '包内容',
  }))
  assert.deepEqual(source, {
    entry: 'site/pReViEw.JSX', modules: { 'site/pReViEw.JSX': entry, 'site/Button.tsx': button },
    imports: {
      'site/pReViEw.JSX': { './Button.tsx': 'site/Button.tsx' },
      'site/Button.tsx': { './button.css': 'site/button.css', './pReViEw.JSX': 'site/pReViEw.JSX' },
    },
    styles: { 'site/button.css': 'button {}' },
  })
})

test('只补充冻结基准依赖，覆盖变更和删除，保留样式顺序且不返回无关应用', { timeout: 60_000 }, async t => {
  const read = await fixture(t)
  const source = await read({ 'src/card.css': 'p { color: green }' })
  assert.equal(source?.entry, 'src/App.tsx')
  assert.deepEqual(source.modules, { 'src/App.tsx': app, 'src/cards/index.ts': "export {Card} from './Card.jsx'", 'src/cards/Card.jsx': card })
  assert.equal(source.imports['src/App.tsx']['./cards'], 'src/cards/index.ts')
  assert.equal(source.imports['src/cards/Card.jsx']['../card.css'], 'src/card.css')
  assert.deepEqual(Object.entries(source.styles), [['src/card.css', 'p { color: green }'], ['src/global.css', 'p { color: red }']])
  const replacement = 'export const Card = () => <p>替换内容</p>'
  const updated = await read({ 'src/cards/Card.jsx': replacement })
  assert.equal(updated?.modules['src/cards/Card.jsx'], replacement)
  assert.deepEqual(updated.styles, { 'src/global.css': 'p { color: red }' })
  const explicit = await read({ 'Preview.tsx': "export {default} from './src/App.js'" })
  assert.equal(explicit?.imports['Preview.tsx']['./src/App.js'], 'src/App.tsx')
  assert.equal(explicit.modules['src/cards/Card.jsx'], card)
  assert.equal(await read({ 'src/unused.jsx': '无关改动' }), undefined)
  assert.equal(await read({ 'src/App.tsx': null, 'src/global.css': '删除了入口' }), undefined)
  await assert.rejects(read({ 'src/cards/Card.jsx': null }), /未找到可预览的本地依赖/)
  for (const name of ['ignored.jsx', 'link.jsx', 'private.ts', 'vite.config.ts']) {
    await assert.rejects(read({ 'src/App.tsx': "import './" + name + "'" }), { statusCode: 409 })
  }
})

test('拒绝动态加载、第三方包、越界路径、敏感文件和 CSS 模块', async () => {
  for (const code of [
    "import 'other-package'", "export * from 'node:fs'", "import './node_modules/other/index.ts'",
    "import './.env.ts'", "import './apiKey.ts'", "import './secrets.ts'", "import '../outside.ts'",
    "import './%2e%2e/outside.ts'", "import 'https://example.invalid/file.ts'",
    "import('./Widget.tsx')", "require('./Widget.tsx')", "import styles from './ui.css'", "import './ui.module.css'",
  ]) {
    await assert.rejects(readComponentSource('', snapshot({
      'App.jsx': code, 'apiKey.ts': '机密', 'secrets.ts': '机密', 'node_modules/other/index.ts': '包',
      '.env.ts': '配置', 'ui.css': '样式', 'ui.module.css': '样式', 'Widget.tsx': '组件',
    })), { statusCode: 409 }, code)
  }
})

test('严格限制组件和样式的编码、单文件大小、依赖数及总大小', async () => {
  const read = (changes: Changes) => readComponentSource('', snapshot(changes))
  await assert.rejects(read({ 'App.tsx': '  ' }), /不能为空/)
  for (const invalid of [Buffer.from([0xff]), Buffer.from([0])]) {
    await assert.rejects(read({ 'App.tsx': "import './site.css'", 'site.css': invalid }), /UTF-8/)
  }
  const limit = 128 * 1024
  await assert.rejects(read({ 'App.tsx': 'x'.repeat(limit + 1) }), /128 KiB/)
  function many(count: number, size: number) {
    const changes: Changes = {}
    for (let i = 0; i < count; i++) changes[i + '.css'] = ' '.repeat(size)
    changes['App.tsx'] = Object.keys(changes).map(name => "import './" + name + "'").join('\n')
    return changes
  }
  await assert.rejects(read(many(32, 1)), /32 个文件/)
  await assert.rejects(read(many(8, limit)), /1 MiB/)
})
