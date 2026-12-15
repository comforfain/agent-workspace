import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { pythonTrialRunner } from '../server/python-trial-runner.ts'

// 项目本身无需本机安装 Python。仅使用受信的微型 HTTP 后端核对容器内进程的管道协议。
const flags = ['-I', '-B', '-S', '-u', '-c']
const python = (process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']).find(name =>
  spawnSync(name, [...flags, 'import sys;sys.exit(sys.version_info < (3,10))'], {
    windowsHide:true, timeout:3000, stdio:'ignore',
  }).status === 0)
const options = {skip: python ? false : '本机缺少 Python 3.10 或更新版本', timeout:15000}
const fixture = String.raw`
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json, os, sys

print('不得混入协议的项目日志')
os.write(1, b'noise\n')
os.write(2, b'stderr noise\n')
jobs = []

class Handler(BaseHTTPRequestHandler):
    def reply(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == '/':
            self.send_response(200)
            self.send_header('Content-Type', 'text/html')
            self.end_headers()
            self.wfile.write(b'<html>offline</html>')
        elif self.path == '/api/jobs':
            self.reply(200, {'jobs': jobs})
        elif jobs and self.path == '/api/status/' + jobs[0]['id']:
            if jobs[0]['status'] == 'running':
                self.reply(200, {'status': 'running'})
                if variant != 'wait':
                    jobs[0]['status'] = 'success'
            else:
                self.reply(200, {'status':'success', 'stats':{
                    'total_candidates':12, 'cache_hits':3, 'http_requests':int(variant == 'network'),
                    'private_field':'unused'}})
        else:
            self.reply(404, {})

    def do_POST(self):
        assert self.path == '/api/run'
        assert self.headers.get_content_type() == 'application/json'
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert data == {'demo':True, 'mode':'mock', 'data_origin':'synthetic'}
        key = format(len(jobs) + 1, '032x')
        jobs.insert(0, {'id':key, 'status':'running', 'kind':'demo',
                        'created_at':'2026-01-01T12:00:00+00:00', 'message':'完成' * 150,
                        'report_url':'/must-not-appear'})
        self.reply(202, {'job_id':key, 'status':'running', 'status_url':'/ignore-this-value'})

def create_server(port, output_root):
    assert port == 0 and output_root.is_dir() and not list(output_root.iterdir())
    assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode
    return ThreadingHTTPServer(('127.0.0.1', port), Handler)
`

function launch(t: TestContext, variant = 'normal') {
  const child = spawn(python!, [...flags, pythonTrialRunner], {windowsHide:true})
  const closed = once(child, 'close')
  t.after(() => { if (child.exitCode === null) child.kill() })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const files: Record<string,string> = {
    'dns_rule_engine/__init__.py': '',
    'dns_rule_engine/web.py': Buffer.from(`variant = "${variant}"\n${fixture}`).toString('base64'),
    'dns_rule_engine/web_ui.html': Buffer.from('<html>offline</html>').toString('base64'),
    'prompts/dns_review_v1.txt': Buffer.from('test').toString('base64'),
  }
  if (variant === 'extra') files['dns_rule_engine/extra.txt'] = 'YWJj'
  child.stdin.write(JSON.stringify({files}) + '\n')
  return {
    send: (command: string) => child.stdin.write(command + '\n'),
    eof: () => child.stdin.end(),
    async next() {
      const line = await lines.next()
      assert.equal(line.done, false, '协议提前关闭')
      return JSON.parse(line.value)
    },
    async finish(code: number) {
      assert.deepEqual(await closed, [code, null])
      assert.equal((await lines.next()).done, true)
      assert.equal(stderr, '')
    },
  }
}

test('离线 Python 入口可直接放入命令参数', () => {
  assert.ok(Buffer.byteLength(pythonTrialRunner) < 14 * 1024)
})

test('真实回环 HTTP 接口按固定载荷运行、轮询，协议仅保留最近三次结果并屏蔽日志', options, async t => {
  const app = launch(t)
  assert.deepEqual(await app.next(), {type:'ready'})
  for (let run = 1; run <= 4; run++) {
    app.send('demo')
    assert.deepEqual(await app.next(), {
      type: 'result',
      stats: {total_candidates:12, cache_hits:3, http_requests:0},
      jobs: Array.from({length:Math.min(run, 3)}, (_, offset) => ({
        id:(run - offset).toString(16).padStart(32, '0'), kind:'demo', status:'success',
        created_at:'2026-01-01T12:00:00+00:00', message:'完成'.repeat(120),
      })),
    })
  }
  app.send('stop')
  await app.finish(0)
})

test('请求计数非零、文件不在白名单、指令不合法时仅返回固定错误并退出', options, async t => {
  for (const variant of ['network', 'extra', 'unknown']) {
    const app = launch(t, variant)
    if (variant !== 'extra') {
      assert.deepEqual(await app.next(), {type:'ready'})
      app.send(variant === 'network' ? 'demo' : 'other')
    }
    assert.deepEqual(await app.next(), {type:'error'})
    await app.finish(1)
  }
})

test('演示未完成时关闭输入管道可终止轮询', options, async t => {
  const app = launch(t, 'wait')
  assert.deepEqual(await app.next(), {type:'ready'})
  app.send('demo')
  await new Promise(resolve => setTimeout(resolve, 200))
  app.eof()
  await app.finish(0)
})
