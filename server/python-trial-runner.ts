// 仅在禁网的临时容器里运行。副本来自标准输入，命令无法指定 URL、路径、上传内容或模型。
export const pythonTrialRunner = String.raw`
import base64
import http.client
import json
import os
from pathlib import Path
import queue
import re
import sys
import tempfile
import threading
import time

# 在导入候选代码前独立保留协议管道，隔离普通 print、HTTP 日志和直接写文件描述符的输出。
reader = os.fdopen(os.dup(0), 'rb')
writer = os.fdopen(os.dup(1), 'wb')
with open(os.devnull, 'r+b', buffering=0) as sink:
    for fd in (0, 1, 2):
        os.dup2(sink.fileno(), fd)

def send(value):
    writer.write(json.dumps(value, ensure_ascii=True, separators=(',', ':')).encode('ascii') + b'\n')
    writer.flush()

def fatal():
    try:
        send({'type': 'error'})
    finally:
        os._exit(1)

def require(ok):
    if not ok:
        raise ValueError()

def unpack(root):
    limit = 8 * 1024 * 1024
    line = reader.readline(limit + 1)
    require(len(line) <= limit and line.endswith(b'\n'))
    packet = json.loads(line)
    require(isinstance(packet, dict) and set(packet) == {'files'})
    files = packet['files']
    require(isinstance(files, dict) and len(files) <= 64)
    required = {'dns_rule_engine/web.py', 'dns_rule_engine/__init__.py',
                'dns_rule_engine/web_ui.html', 'prompts/dns_review_v1.txt'}
    require(required.issubset(files))
    total = 0
    for name, encoded in files.items():
        require(name in required or re.fullmatch(r'dns_rule_engine/[a-z_]+\.py', name))
        require(isinstance(encoded, str))
        content = base64.b64decode(encoded, validate=True)
        total += len(content)
        require(total <= 5 * 1024 * 1024)
        target = root / name
        target.parent.mkdir(exist_ok=True)
        with target.open('xb') as out:
            out.write(content)

stopped = threading.Event()
commands = queue.Queue(maxsize=4)

def read_commands():
    try:
        while True:
            line = reader.readline(16)
            if line in (b'', b'stop', b'stop\n', b'stop\r\n'):
                stopped.set()
                # 即使项目处理器卡在响应中，也不让关闭操作一直等待。
                timer = threading.Timer(2, os._exit, args=(0,))
                timer.daemon = True
                timer.start()
                commands.put(None)
                return
            require(line in (b'demo\n', b'demo\r\n'))
            commands.put_nowait('demo')
    except BaseException:
        stopped.set()
        commands.put('error')

def request(port, path, deadline):
    remaining = deadline - time.monotonic()
    require(remaining > 0)
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=min(3, remaining))
    try:
        post = path == '/api/run'
        if post:
            body = b'{"demo":true,"mode":"mock","data_origin":"synthetic"}'
            connection.request('POST', path, body, {'Content-Type': 'application/json'})
        else:
            connection.request('GET', path)
        response = connection.getresponse()
        require(response.status == (202 if post else 200))
        limit = 1024 * 1024 if path == '/' else 128 * 1024
        data = response.read(limit + 1)
        require(0 < len(data) <= limit)
        if path == '/':
            require(response.headers.get_content_type() == 'text/html' and b'<html' in data.lower())
            return
        require(response.headers.get_content_type() == 'application/json')
        value = json.loads(data)
        require(isinstance(value, dict))
        return value
    finally:
        connection.close()

def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r'[0-9a-f]{32}', value)

def clean_job(job):
    require(valid_id(job['id']) and job['kind'] == 'demo' and job['status'] == 'success')
    require(isinstance(job['created_at'], str) and 0 < len(job['created_at']) <= 64)
    require(isinstance(job['message'], str))
    return {'id': job['id'], 'status': 'success', 'kind': 'demo',
            'created_at': job['created_at'], 'message': job['message'][:240]}

def demo(port):
    deadline = time.monotonic() + 45
    created = request(port, '/api/run', deadline)
    job_id = created['job_id']
    require(valid_id(job_id) and created['status'] == 'running')
    # 不跟随项目返回的链接。查询只使用刚创建的任务编号和固定路径。
    while not stopped.is_set():
        status = request(port, '/api/status/' + job_id, deadline)
        jobs = request(port, '/api/jobs', deadline)['jobs']
        require(isinstance(jobs, list) and jobs and jobs[0]['id'] == job_id)
        if status['status'] == 'success':
            stats = {key: status['stats'][key] for key in ('total_candidates', 'cache_hits', 'http_requests')}
            require(all(type(n) is int and 0 <= n <= 1000000 for n in stats.values()))
            require(stats['http_requests'] == 0 and stats['cache_hits'] <= stats['total_candidates'])
            return {'type': 'result', 'jobs': [clean_job(j) for j in jobs[:3]], 'stats': stats}
        require(status['status'] == 'running')
        stopped.wait(0.1)

def run(root):
    unpack(root)
    output = root / 'output'
    output.mkdir()
    tempfile.tempdir = str(root)
    sys.path.insert(0, str(root))
    from dns_rule_engine.web import create_server
    server = create_server(port=0, output_root=output)
    port = server.server_port
    require(server.server_address == ('127.0.0.1', port) and 0 < port <= 65535)
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    try:
        deadline = time.monotonic() + 10
        request(port, '/', deadline)
        require(request(port, '/api/jobs', deadline)['jobs'] == [])
        send({'type': 'ready'})
        threading.Thread(target=read_commands, daemon=True).start()
        while True:
            command = commands.get()
            if command is None:
                break
            require(command == 'demo')
            if not stopped.is_set():
                result = demo(port)
                if not stopped.is_set():
                    send(result)
    finally:
        server.shutdown()
        server.server_close()

watchdog = threading.Timer(300, fatal)
watchdog.daemon = True
watchdog.start()
try:
    with tempfile.TemporaryDirectory(dir='/tmp' if os.name == 'posix' else None) as work:
        run(Path(work))
except BaseException:
    fatal()
os._exit(0)
`
