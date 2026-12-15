import {execFile, spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {promisify} from 'node:util'
import {pythonTrialRunner} from './python-trial-runner.ts'

const executable = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe'
const local = ['--host', 'npipe:////./pipe/docker_engine']
const execute = promisify(execFile)
const unavailable = '无法连接本机 Docker Desktop。请启动 Linux 容器引擎后重试。'
const noImage = '未找到可用的本地 Python 镜像。可使用 python:3.12-slim，工作台不会自行下载。'
const failed = '项目服务没有正常响应，请检查项目入口和合成演示是否能独立运行。'
export const cleanupFailure = '未能确认临时容器已移除，请在 Docker Desktop 中核对 aw-trial 容器。'

export class TrialFailure extends Error {}
export type TrialEvents = {ready: (run: () => void) => void; result: (data: unknown) => void}
export type TrialRunner = (files: Record<string, string>, signal: AbortSignal, events: TrialEvents) => Promise<void>

// 使用固定的本机引擎和受限命令，不从工作区或页面读取启动参数、上下文、镜像或挂载。
function cliOptions() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(?:SystemRoot|WINDIR|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(k)))
  return {env, windowsHide: true, cwd: 'C:\\Program Files\\Docker\\Docker\\resources\\bin'}
}
async function command(args: string[], signal?: AbortSignal) {
  const response = await execute(executable, [...local, ...args], {...cliOptions(), signal, timeout: 8000, maxBuffer: 256 * 1024})
  return response.stdout.trim()
}

export function selectImage(list: string) {
  // 本机既有的 Python 3.11 运行镜像仅按已验证的完整内容 ID 复用，不信任同名的其他构建。
  const known = 'sha256:67d678a5eb521769349bfb4f478147b377fd9110dd1959c0c273c286bead59ac'
  const entries = list.split(/\r?\n/).map(line => line.split(' '))
  if (entries.some(([, id]) => id === known)) return known
  for (const name of ['python:3.12-slim','python:3.11-slim','python:3.12','python:3.11']) {
    const image = entries.find(([tag, id]) => tag === name && /^sha256:[0-9a-f]{64}$/.test(id))
    if (image) return image[1]
  }
  throw new TrialFailure(noImage)
}

export function createTrialArgs(name: string, image: string, program = pythonTrialRunner) {
  return ['create', '--pull=never', '--rm', '-i', '--name', name, '--label', 'agent.workspace.trial=' + name,
    '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--user=65534:65534', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--pids-limit=32', '--memory=256m', '--memory-swap=256m', '--cpus=1', '--no-healthcheck',
    '--log-driver=none', '--workdir=/tmp', '--entrypoint=/usr/bin/env', image,
    '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp', 'TMPDIR=/tmp', 'LANG=C.UTF-8',
    '/usr/bin/timeout', '-s', 'KILL', program === pythonTrialRunner ? '300' : '120',
    '/usr/local/bin/python', '-I', '-B', '-S', '-u', '-c', program]
}

async function cleanup(name: string, created: string) {
  const inspect = () => command(['container', 'ls', '-aq', '--no-trunc', '--filter', 'label=agent.workspace.trial=' + name,
    '--filter', 'name=^/' + name + '$'])
  try {
    const id = await inspect()
    if (!id) return
    if (!/^[a-f0-9]{64}$/.test(id) || (created && id !== created)) throw Error()
    // --rm 可能先完成，最终只以本轮私有标签和完整 ID 的复核为准。
    await command(['container', 'rm', '--force', id]).catch(() => {})
    if (await inspect()) throw Error()
  } catch { throw new TrialFailure(cleanupFailure) }
}

function start(id: string) {
  return spawn(executable, [...local, 'start', '-a', '-i', id], {...cliOptions(), stdio: ['pipe','pipe','ignore']})
}
export type TrialProcess = ReturnType<typeof start>

async function attach(child: TrialProcess, files: Record<string,string>, signal: AbortSignal, events: TrialEvents) {
  let timeout: NodeJS.Timeout | undefined
  const stop = () => {
    if (timeout) return
    child.stdin.end('stop\n')
    timeout = setTimeout(() => child.kill(), 2500)
  }
  let error: TrialFailure | undefined
  function fail() {
    error = new TrialFailure(failed)
    stop()
  }
  const exited = new Promise<void>(resolve => {
    child.on('error', fail)
    child.stdin.on('error', () => { if (!signal.aborted) fail() })
    child.stdout.on('error', fail)
    child.once('close', () => resolve())
  })
  // 绝不把容器日志、异常或路径回传给网页。限制整个会话输出，并验证协议顺序。
  let buffer = ''
  let size = 0
  let ready = false
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    if (signal.aborted || error) return
    if ((size += Buffer.byteLength(chunk)) > 64 * 1024) return fail()
    buffer += chunk
    try {
      for (let pos = buffer.indexOf('\n'); pos !== -1; pos = buffer.indexOf('\n')) {
        const event = JSON.parse(buffer.slice(0, pos))
        buffer = buffer.slice(pos + 1)
        if (!ready && event?.type === 'ready') {
          ready = true
          events.ready(() => {
            if (!signal.aborted && !error) child.stdin.write('demo\n')
          })
        } else if (ready && event?.type === 'result') events.result(event)
        else return fail()
      }
    } catch { fail() }
  })
  signal.addEventListener('abort', stop, {once: true})
  try {
    if (signal.aborted) stop()
    else child.stdin.write(JSON.stringify({files}) + '\n')
    await exited
    if (!signal.aborted) throw error ?? new TrialFailure(failed)
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', stop)
  }
}

type ImageQuery = (args: string[]) => Promise<string>
export type TrialImageStatus = 'found' | 'unavailable' | 'no-image' | 'unknown' | 'unsupported'

// 预检和正式运行使用同一份规则。预检只看本机镜像，不创建容器，正式运行时再核对一次。
async function localImage(query: ImageQuery) {
  const list = await query(['image','ls','--no-trunc','--format','{{.Repository}}:{{.Tag}} {{.ID}}'])
    .catch(() => { throw new TrialFailure(unavailable) })
  const image = selectImage(list)
  const config = await query(['image','inspect',image,'--format','{{.Os}} {{json (index .Config "Volumes")}}'])
    .catch(() => { throw new TrialFailure(noImage) })
  if (!['linux null','linux {}'].includes(config)) throw new TrialFailure(noImage)
  return image
}

export async function inspectTrialImage(signal: AbortSignal, query: ImageQuery = args => command(args,signal),
  platform = process.platform): Promise<TrialImageStatus> {
  if (platform !== 'win32') return 'unsupported'
  try {
    await localImage(args => { signal.throwIfAborted(); return query(args) })
    return signal.aborted ? 'unknown' : 'found'
  } catch (reason) {
    if (signal.aborted || !(reason instanceof TrialFailure)) return 'unknown'
    return reason.message === noImage ? 'no-image' : 'unavailable'
  }
}

// 试用和补测共享资源上限、容器身份和清理路径。程序只能取自服务端固定脚本。
export async function withTrialContainer<T>(signal: AbortSignal, program: string,
  run: (child: TrialProcess) => Promise<T>): Promise<T> {
  const name = 'aw-trial-' + randomUUID()
  if (process.platform !== 'win32') throw new TrialFailure('当前仅支持 Windows 本机 Docker Desktop。')
  signal.throwIfAborted()
  const image = await localImage(command)
  signal.throwIfAborted()
  let id = ''
  try {
    const value = await command(createTrialArgs(name, image, program))
    if (!/^[0-9a-f]{64}$/.test(value)) throw Error()
    id = value
    signal.throwIfAborted()
    return await run(start(id))
  } catch (reason) {
    if (reason instanceof TrialFailure) throw reason
    throw new TrialFailure('无法创建本机隔离容器。请检查 Docker Desktop 是否可用。')
  } finally { await cleanup(name, id) }
}

export const dockerTrial: TrialRunner = (files, signal, events) =>
  withTrialContainer(signal, pythonTrialRunner, child => attach(child, files, signal, events))
