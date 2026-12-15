import type {ProjectTestReport} from '../shared/project-tests.ts'
import {excludeProjectPath} from './project-scope.ts'
import {cleanupFailure, TrialFailure, type TrialProcess, withTrialContainer} from './project-trial-docker.ts'

export type ProjectTestCounts = Omit<ProjectTestReport, 'checkedAt'>

const invalid = () => new TrialFailure('项目测试没能完整跑完。请检查测试文件和所需的运行环境。')
const maxPacket = 8 * 1024 * 1024
const maxBytes = 5 * 1024 * 1024
const maxFile = 1024 * 1024
const maxFiles = 256
const maxTests = 20000
const pattern = [
  'dns_rule_engine/(?:[a-z_]+\\.py|web_ui\\.html)',
  'prompts/dns_review_v[12]\\.txt',
  'tests/(?:__init__|test_[a-zA-Z0-9_]+)\\.py',
  'config/[a-zA-Z0-9_.-]+\\.json',
  'data/(?:formal-v1|public|teammate)/[a-zA-Z0-9_.-]+\\.(?:csv|json)',
].join('|')
const allowed = new RegExp('^(?:' + pattern + ')$')

// 不把项目内容放到命令行、日志或挂载目录中。程序和文件名规则固定，文件仅从 stdin 传入。
export const pythonTestRunner = String.raw`
import base64
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest

def require(ok):
    if not ok:
        raise ValueError()

def unpack(root):
    packet = sys.stdin.buffer.readline(${maxPacket} + 1)
    require(len(packet) <= ${maxPacket} and packet.endswith(b'\n'))
    files = json.loads(packet)['files']
    require(isinstance(files, dict) and len(files) <= ${maxFiles})
    expected = set()
    total = 0
    for name, value in files.items():
        require(len(name) <= 240 and '/.' not in name and re.fullmatch(r'${pattern}', name))
        data = base64.b64decode(value, validate=True)
        total += len(data)
        require(len(data) <= ${maxFile} and total <= ${maxBytes})
        require(not re.search(r'[\x00-\x08\x0b\x0e-\x1f\x7f]', data.decode('utf-8')))
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as output:
            output.write(data)
        if name.startswith('tests/test_'):
            expected.add(path.stem)
    require(expected)
    return expected

def cases(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from cases(item)
        else:
            require(isinstance(item, unittest.TestCase))
            yield item

# 不保留断言内容、回溯或跳过原因。子用例可能多次报错，一个测试最多计一次。
class Counts(unittest.TestResult):
    def __init__(self, pending):
        super().__init__()
        self.pending = pending
        self.current = None
        self.failed = 0
        self.ignored = 0

    def startTest(self, test):
        require(self.current is None)
        self.pending.remove(id(test))
        self.current = test
        self.state = None
        super().startTest(test)

    def mark(self, state):
        require(self.current is not None)
        self.state = max(self.state or 0, state)

    def addSuccess(self, test):
        self.mark(1)

    def addSkip(self, test, reason):
        self.mark(2)

    def addFailure(self, test, err):
        self.mark(3)

    def addUnexpectedSuccess(self, test):
        self.mark(3)

    def addSubTest(self, test, subtest, err):
        if err is not None:
            self.mark(3)

    addError = addFailure
    addExpectedFailure = addSkip

    def stopTest(self, test):
        require(test is self.current and self.state is not None)
        self.failed += int(self.state == 3)
        self.ignored += int(self.state == 2)
        self.current = None
        super().stopTest(test)

def run(root):
    expected = unpack(root)
    # 项目输出和子进程输出都丢弃，不能混入统计结果。
    with open(os.devnull, 'r+b', buffering=0) as sink:
        for fd in (0, 1, 2):
            os.dup2(sink.fileno(), fd)
    os.chdir(root)
    sys.path.insert(0, str(root))
    loader = unittest.TestLoader()
    suite = loader.discover(str(root / 'tests'), pattern='test_*.py')
    require(not loader.errors)
    discovered = list(cases(suite))
    require(0 < len(discovered) <= ${maxTests})
    require({type(test).__module__ for test in discovered} == expected)
    result = Counts({id(test) for test in discovered})
    suite.run(result)
    require(not result.pending and result.current is None and result.testsRun == len(discovered))
    return dict(total=result.testsRun, failed=result.failed, skipped=result.ignored, files=len(expected))

try:
    writer = os.dup(1)
    cwd = os.getcwd()
    with tempfile.TemporaryDirectory() as temp:
        try:
            result = run(Path(temp).resolve())
        finally:
            os.chdir(cwd)
    os.write(writer, json.dumps(result, separators=(',', ':')).encode('ascii') + b'\n')
except BaseException:
    os._exit(1)
`

export function testRunnerInput(files: Record<string,string>) {
  const paths = Object.keys(files)
  if (paths.length > maxFiles || new Set(paths.map(p => p.toLowerCase())).size !== paths.length) throw invalid()
  const count = paths.filter(p => p.startsWith('tests/test_')).length
  if (!count) throw invalid()
  let size = 0
  for (const path of paths) {
    const encoded = files[path]
    if (!allowed.test(path) || path.length > 240 || path.includes('/.') || excludeProjectPath(path) || typeof encoded !== 'string' ||
      encoded.length > 4 * Math.ceil(maxFile / 3)) throw invalid()
    const content = Buffer.from(encoded, 'base64')
    size += content.length
    if (content.length > maxFile || size > maxBytes || content.toString('base64') !== encoded) throw invalid()
    let text: string
    try { text = new TextDecoder('utf-8',{fatal:true}).decode(content) }
    catch { throw invalid() }
    if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) throw invalid()
  }
  const input = JSON.stringify({files}) + '\n'
  if (Buffer.byteLength(input) > maxPacket) throw invalid()
  return {count, input}
}

export function parseTestCounts(output: string, expected: number): ProjectTestCounts {
  // 容器输出不可信。只接受一次完整、无附加字段、无日志的数字结果。
  const match = /^\{"total":(\d{1,5}),"failed":(\d{1,5}),"skipped":(\d{1,5}),"files":(\d{1,3})\}\r?\n$/.exec(output)
  if (!match) throw invalid()
  const [total, failed, skipped, files] = match.slice(1).map(Number)
  if (!files || files > maxFiles || files !== expected || total < files || total > maxTests || failed + skipped > total) throw invalid()
  return {total, failed, skipped, files}
}

async function collect(child: TrialProcess, signal: AbortSignal, input: string, count: number) {
  let output = ''
  let failed = false
  const stop = () => {
    if (failed) return
    failed = true
    child.kill()
  }
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  child.on('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    if (output.length + chunk.length > 128) stop()
    else output += chunk
  })
  signal.addEventListener('abort', stop, {once:true})
  try {
    if (signal.aborted) stop()
    else child.stdin.end(input)
    if (await closed !== 0 || failed) throw invalid()
    return parseTestCounts(output, count)
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

export async function runProjectTests(files: Record<string,string>, signal: AbortSignal): Promise<ProjectTestCounts> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(120000)])
  try {
    const {input, count} = testRunnerInput(files)
    if (!limit.aborted) {
      const result = await withTrialContainer(limit, pythonTestRunner, child => collect(child, limit, input, count))
      if (!limit.aborted) return result
    }
  } catch (error) {
    if (error instanceof TrialFailure && (error.message === cleanupFailure || !limit.aborted)) throw error
    if (!limit.aborted) throw invalid()
  }
  throw new TrialFailure(signal.aborted ? '已经停止补测。' : '补测超过 2 分钟，已停止。')
}
