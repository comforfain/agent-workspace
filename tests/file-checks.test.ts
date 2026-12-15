import assert from 'node:assert/strict'
import test from 'node:test'
import { fileChecks } from '../server/file-checks.ts'

const bytes = (text: string) => Buffer.from(text)
const check = (path: string, text: string, old?: string) =>
  fileChecks(path, old === undefined ? null : bytes(old), bytes(text))
const syntax = (path: string, text: string, old?: string) =>
  check(path, text, old).find(item => item.id === 'syntax')!

test('只有成组的合并标记算冲突，旧问题不触发自动修改', () => {
  const conflict = '<<<<<<< HEAD\r\n1\r\n||||||| base\r\n0\r\n=======\r\n2\r\n>>>>>>> topic'
  const clean = '分隔线\n=======\n>>>>>>> end'
  assert.equal(check('a.txt', clean)[0].status, 'pass')
  assert.equal(check('a.txt', conflict)[0].status, 'fail')
  assert.equal(check('a.txt', '说明\n' + conflict, conflict)[0].status, 'skip')
  assert.equal(check('a.txt', conflict + '\n' + conflict, conflict)[0].status, 'fail')
  assert.equal(check('a.txt', clean, conflict)[0].status, 'pass')
  assert.equal(check('a.txt', conflict.replace('=======', '========'))[0].status, 'pass')
})

test('解析源码时不执行代码、不读取导入和配置，不把类型不匹配当成语法问题', () => {
  for (const ext of ['js', 'mjs', 'cjs', 'jsx', 'ts', 'cts', 'mts', 'tsx']) {
    assert.equal(syntax('app.' + ext, 'throw Error("如果执行就会失败");').status, 'pass')
    assert.equal(syntax('app.' + ext, 'const bad = ;').status, 'fail')
  }
  assert.equal(syntax('ui.tsx', 'import X from "./missing"; const a: string = 1; export default <X />').status, 'pass')
  assert.equal(syntax('ui.jsx', 'export default <main></span>').status, 'fail')
  assert.equal(syntax('ui.js', 'const a:number=2').status, 'fail')
  assert.equal(syntax('ui.ts', 'const a:number=2').status, 'pass')
  assert.equal(syntax('ui.ts', 'const a=;', 'const a=;').status, 'skip')
  assert.equal(syntax('ui.ts', 'const a=; const b=;', 'const a=;').status, 'fail')
  assert.equal(syntax('ui.ts', 'const a=4', 'const a=;').status, 'pass')
})

test('普通 JSON 严格检查，配置文件允许注释，错误不带文件名和原文', () => {
  assert.equal(syntax('data.JSON', '\uFEFF{"hi":42}').status, 'pass')
  assert.equal(syntax('theme.json', '{"hi":true,}').status, 'fail')
  assert.equal(syntax('theme.json', '{', '{').status, 'skip')
  assert.equal(syntax('tsconfig.app.json', '{/*v*/"x":1,}').status, 'pass')
  assert.equal(syntax('tsconfig.json', '{"extends":"./not-installed",}').status, 'pass')
  assert.equal(syntax('.vscode/settings.json', '{').status, 'fail')
  const result = syntax('NEVER_ECHO.json', '{"NEVER_ECHO":SECRET_TEXT}')
  assert.equal(result.status, 'fail')
  assert.ok(result.fix)
  assert.doesNotMatch(JSON.stringify(result), /NEVER_ECHO|SECRET_TEXT/)
})

test('网页只核对内联脚本，忽略外部脚本、注释、模板和数据块', () => {
  const ignored = '<script src="./code.js">if (</script><!--<script>if (</script>-->' +
    '<script type="application/json">{</script><textarea><script>const =</script></textarea>'
  assert.equal(syntax('index.html', ignored).status, 'skip')
  assert.equal(syntax('index.html', ignored + '<script>const a=1</script>').status, 'pass')
  assert.equal(syntax('index.html', ignored + "<SCRIPT type='module'>const a=;</SCRIPT>").status, 'fail')
  assert.equal(syntax('index.html', '<script>let a=;</script>', '<script>let b=;</script>').status, 'skip')
  assert.equal(syntax('index.html', '<script>let a=;</script>', '<main></main>').status, 'fail')
  assert.equal(syntax('index.html', '<script>let a=1</script>'.repeat(100)).status, 'skip')
})

test('删除、超限、非 UTF-8 和二进制文件均明确跳过；缺少可比基准不会误报新问题', () => {
  for (const value of [null, Buffer.alloc(256 * 1024 + 1, 97), Buffer.from([0xff]), Buffer.from([0])]) {
    assert.deepEqual(fileChecks('a.ts', bytes('x'), value).map(c => c.status), ['skip'])
  }
  assert.equal(fileChecks('a.ts', Buffer.from([255]), bytes('let a=;')).find(c => c.id === 'syntax')?.status, 'skip')
  assert.equal(syntax('note.py', 'print(42)').status, 'skip')
  assert.equal(syntax('bad.json', '').status, 'fail')
})
