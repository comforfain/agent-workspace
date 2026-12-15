import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'
import {createTrialArgs, TrialFailure} from '../server/project-trial-docker.ts'
import {parseTestCounts, pythonTestRunner, runProjectTests, testRunnerInput} from '../server/project-test-runner.ts'

const flags = ['-I', '-B', '-S', '-u', '-c']
const python = (process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']).find(name =>
  spawnSync(name, [...flags, 'import sys;sys.exit(sys.version_info < (3,10))'], {
    windowsHide:true, timeout:3000, stdio:'ignore',
  }).status === 0)
const options = {skip: python ? false : '本机缺少 Python 3.10 或更新版本', timeout:30000}
const encode = (text: string) => Buffer.from(text).toString('base64')

// 只使用本文件里写死的小样本验证容器协议。这里不读用户文件，不启动 Docker。
function fixture(files: Record<string,string>, code: number) {
  const input = JSON.stringify({files: Object.fromEntries(Object.entries(files)
    .map(([name, source]) => [name, encode(source)]))}) + '\n'
  const result = spawnSync(python!, [...flags, pythonTestRunner], {
    windowsHide:true, timeout:8000, encoding:'utf8', input,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.stderr, '')
  assert.equal(result.status, code)
  return result.stdout
}
const good = 'import unittest\nclass Sample(unittest.TestCase):\n    def test_good(self): self.assertTrue(True)\n'

test('补测与项目试运行共用本机隔离容器限制，用固定入口和 120 秒超时', () => {
  const args = createTrialArgs('aw-trial-id', 'sha256:' + 'a'.repeat(64), pythonTestRunner)
  assert.ok(Buffer.byteLength(pythonTestRunner) < 14 * 1024)
  assert.ok(args.includes('--network=none') && args.includes('--pull=never') && args.includes('--log-driver=none'))
  assert.ok(args.includes('--read-only') && args.includes('--user=65534:65534') && args.includes('--rm'))
  assert.ok(!args.some(arg => /^(-[vp]|--volume|--mount|--privileged|--publish|--env|--device)/.test(arg)))
  assert.deepEqual(args.slice(-8), ['120','/usr/local/bin/python',...flags,pythonTestRunner])
})

test('补测不会因为协议混入原项目日志、字段或错误计数而报告通过', () => {
  const line = '{"total":3,"failed":1,"skipped":0,"files":2}\n'
  assert.deepEqual(parseTestCounts(line, 2), {total:3,failed:1,skipped:0,files:2})
  for (const content of [line + line, 'LOG\n' + line, line + 'x', line.trim(),
    line.replace('3', '0'),line.replace('3', '1'),line.replace('3', '20001'),
    line.replace('1', '-1'),line.replace('0', '3'),line.replace('2', '1'),
    line.replace('}', ',"exception":"PRIVATE"}')]) {
    assert.throws(() => parseTestCounts(content, 2), (e: unknown) => e instanceof TrialFailure && !/PRIVATE/.test(e.message))
  }
})

test('装包范围不符、大小写冲突、非法文本、超限和提前取消时不接触 Docker', async () => {
  const valid = {'tests/test_one.py': encode(good)}
  assert.equal(testRunnerInput(valid).count, 1)
  const invalid: Record<string,string>[] = [
    {}, {'tests/__init__.py':''},
    ...['../tests/test_x.py', 'tests/test_x.py\n', '/tests/test_x.py', 'tests\\test_x.py',
      'tests/test_ONE.py','tests/test_x.js','config/../secret.json','config/.private.json','config/credentials.json',
      'other.csv','data/out/abc.json']
      .map(path => ({...valid, [path]: ''})),
    ...['!',encode('\x00'),'/w==',encode('x'.repeat(1024 * 1024 + 1))]
      .map(content => ({...valid, 'tests/test_x.py': content})),
  ]
  for (const files of invalid) {
    assert.throws(() => testRunnerInput(files), /项目测试没能完整跑完/)
  }
  await assert.rejects(runProjectTests(valid, AbortSignal.abort()), /已经停止补测/)
})

test('从项目根目录发现测试，导入模块、读取固定数据、启动同一 Python 子进程，屏蔽输出', options, () => {
  const output = fixture({
    'dns_rule_engine/__init__.py': '',
    'dns_rule_engine/sample.py': 'def answer(): return 42',
    'data/formal-v1/example.csv': 'id,name\n42,sample',
    'config/demo.json': '{}',
    'prompts/dns_review_v1.txt': 'example',
    'tests/__init__.py': '',
    'tests/test_other.py': good,
    'tests/test_demo.py': [
      'import unittest, os, subprocess, sys',
      'from pathlib import Path',
      'from dns_rule_engine.sample import answer',
      'print("PRIVATE")',
      'os.write(1, b\'{"total":9,"failed":0,"skipped":0,"files":2}\\n\')',
      'os.write(2, b"PRIVATE")',
      'class Sample(unittest.TestCase):',
      '    def test_demo(self):',
      '        self.assertEqual(answer(), 42)',
      '        self.assertTrue(sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode)',
      '        self.assertTrue(Path("data/formal-v1/example.csv").is_file())',
      '        subprocess.run([sys.executable, "-B", "-S", "-c", "from dns_rule_engine.sample import answer; assert answer() == 42"], check=True)',
    ].join('\n'),
  }, 0)
  assert.deepEqual(parseTestCounts(output, 2), {total:2, failed:0, skipped:0, files:2})
})

test('区分错误、失败、跳过和预期失败，重复失败的子用例只算一次', options, () => {
  const output = fixture({'tests/test_counts.py':good + [
    '    def test_error(self): raise RuntimeError("PRIVATE")',
    '    def test_fail(self): self.fail("PRIVATE")',
    '    def test_skip(self): self.skipTest("PRIVATE")',
    '    @unittest.expectedFailure',
    '    def test_known(self): self.fail("PRIVATE")',
    '    def test_sub(self):',
    '        for i in range(4):',
    '            with self.subTest(i=i): self.fail("PRIVATE")',
  ].join('\n')}, 0)
  assert.deepEqual(parseTestCounts(output, 1), {total:6, failed:3, skipped:2, files:1})
})

test('没有测试、发现不全、导入异常、路径越界、非文本和提前中断不输出结果', options, () => {
  const valid = {'tests/test_good.py': good}
  for (const files of [{}, {...valid, 'tests/test_empty.py': ''},
    {...valid, 'tests/test_import.py': 'raise Exception("PRIVATE")'},
    {...valid, 'tests/../secret.py':''}, {...valid, 'data/public/sample.csv':'\x00binary'},
    {...valid, 'tests/test_abort.py': 'import os;os._exit(1)'}]) {
    assert.equal(fixture(files, 1), '')
  }
})
