import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { visualImages } from './visual-png.ts'
import type { ModelConfig } from '../shared/agents.ts'
import { isModelDenied, modelDenialEvidence, modelDeniedMessage } from '../shared/model-access.ts'
import type { AgentEvent, AgentResult as RunResult } from './agents.ts'

const execute = promisify(execFile)
const windows = process.platform === 'win32'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const maxEventLength = 4 * 1024 * 1024

export interface Runtime {
  name: string
  installed: boolean
  version: string | null
  detail?: string
}

export type NativeEvent = AgentEvent
export type CodexModel = ModelConfig

interface RunInput {
  cwd: string
  prompt: string
  nativeSessionId: string | null
  images?: readonly Buffer[]
  codexModel?: CodexModel
  onEvent: (event: NativeEvent) => void
  onSessionId: (id: string) => void
}

interface WriteReports {
  onCommand?: (result: { command: string; exitCode: number }) => void
  onUsage?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }) => void
}

type WriteInput = Omit<RunInput, 'nativeSessionId' | 'images'> & WriteReports
interface Launcher { file: string; args: string[] }

function findLauncher(tool: 'codex' | 'agy'): Launcher | undefined {
  const override = tool === 'codex' ? process.env.AGENT_WORKSPACE_CODEX_PATH : process.env.AGENT_WORKSPACE_AGY_PATH
  const candidates: string[] = []
  if (override) {
    if (!isAbsolute(override)) return
    candidates.push(override)
  } else {
    const directories = (process.env.PATH ?? '').split(delimiter).map(dir => dir.replace(/^"|"$/g, '')).filter(dir => isAbsolute(dir))
    directories.push(join(homedir(), '.local', 'bin'))
    if (tool === 'agy') {
      if (process.env.LOCALAPPDATA) directories.push(join(process.env.LOCALAPPDATA, 'agy', 'bin'))
      directories.push(join(homedir(), 'AppData', 'Local', 'agy', 'bin'), join(homedir(), '.gemini', 'bin'))
    }
    for (const dir of directories) {
      candidates.push(join(dir, windows ? tool + '.exe' : tool))
      if (windows && tool === 'codex') {
        // npm 的 .cmd 经过 cmd.exe 解释。直接启动官方 JS 入口可保持参数边界。
        candidates.push(join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'))
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue
    } catch { continue }
    if (/\.[cm]?js$/i.test(candidate)) return { file: process.execPath, args: [candidate] }
    if (!windows || /\.exe$/i.test(candidate)) return { file: candidate, args: [] }
  }
}

async function probe(tool: 'codex' | 'agy', name: string): Promise<Runtime> {
  try {
    const launcher = findLauncher(tool)
    if (!launcher) return { name, installed: false, version: null, detail: '未找到可执行文件' }
    const { stdout } = await execute(launcher.file, [...launcher.args, '--version'], {
      windowsHide: true, timeout: 6000, maxBuffer: 64 * 1024,
    })
    const version = stdout.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0] ?? null
    return { name, installed: true, version, detail: version ? '已检测到 CLI' : '未识别版本输出' }
  } catch {
    return { name, installed: false, version: null, detail: '无法完成版本检测' }
  }
}

export async function detectRuntimes() {
  const [codex, antigravity] = await Promise.all([probe('codex', 'Codex CLI'), probe('agy', 'Antigravity CLI')])
  return { codex, antigravity }
}

function safeText(message: string) {
  return message.replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|AIza)[\w-]{10,}/g, '[redacted]')
    .replace(/\b((?:[\w-]+[_-])?(?:api[_-]?key|token|secret|password))(["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1$2[redacted]')
}

async function stopProcessTree(child: ChildProcess): Promise<boolean> {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null) return false
  try {
    if (!windows) return process.kill(-pid, 'SIGKILL')
    const command = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    await execute(command, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
    return true
  } catch {
    // 退回仅终止主进程时，不能用其退出码证明整棵进程树已经停止。
    try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') } catch { /* 保留失败状态。 */ }
    return false
  }
}

// 两种执行模式都关闭能在沙盒外操作的入口。
const restrictedFeatures = ['apps', 'plugins', 'hooks', 'computer_use', 'browser_use', 'in_app_browser', 'multi_agent', 'skill_mcp_dependency_install']
const baseFlags = ['--no-daemon', '-a', 'never', ...restrictedFeatures.flatMap(name => ['--disable', name])]
// 只选用 Windows 隔离后端。普通会话仍显式只读，写入权限只由独立工作区的配置授予。
const windowsSandboxFlags = windows ? ['--enable', 'prefer_mxc', '-c', 'windows.sandbox="elevated"'] : []

// 图片点评使用新会话。禁用工具、自动化与搜索，保留正常聊天和代码写入原有的能力。
const visualFlags = [...baseFlags,
  ...['shell_tool', 'unified_exec', 'shell_snapshot', 'code_mode', 'code_mode_host', 'view_image',
    'image_generation', 'multi_agent_v2', 'agent_message_board', 'workspace_dependencies', 'sleep_tool',
    'skill_search', 'tool_suggest', 'browser_use_external', 'standalone_web_search']
    .flatMap(name => ['--disable', name]),
  '-c', 'web_search="disabled"', '-c', 'notify=[]',
]

function writeFlags() {
  // 每轮使用独立命名，避免 Codex 将同名的用户配置与本轮权限合并。
  const profile = 'agent-workspace-' + randomUUID()
  // Windows 的 Node 可以按用户安装在 AppData 下。只开放服务自身的二进制文件给工具子进程。
  const toolReads: string[] = []
  if (windows) {
    toolReads.push(process.execPath)
    // 桌面版的 PowerShell 依赖同目录的 .NET 运行库。只开放固定安装目录，拒绝重定向。
    const bundledShell = join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'native', 'powershell')
    if (statSync(join(bundledShell, 'pwsh.exe'), { throwIfNoEntry: false })?.isFile() &&
        relative(bundledShell, realpathSync.native(bundledShell)) === '') toolReads.push(bundledShell)
  }
  const fileRules = ['":root"="deny"', '":minimal"="read"', '":tmpdir"="deny"', '":slash_tmp"="deny"',
    ...toolReads.map(file => JSON.stringify(file) + '="read"')]
  const filesystem = '{' + fileRules.join(',') + '}'
  return [
    ...['multi_agent_v2', 'agent_message_board', 'image_generation', 'workspace_dependencies']
      .flatMap(name => ['--disable', name]),
    // code_mode_only 模型通过随 CLI 安装的 V8 主机转发原生工具；文件和命令仍受回合的权限配置约束。
    '--enable', 'code_mode_host',
    // 原生工作区模板保护 .git 等元数据；其余磁盘默认不可读，仅放行运行常用工具的环境。
    '-c', 'default_permissions=' + JSON.stringify(profile),
    '-c', 'permissions.' + profile + '={extends=":workspace",filesystem=' + filesystem + ',network={enabled=false}}',
    '-c', 'web_search="disabled"', '-c', 'notify=[]',
    '-c', 'shell_environment_policy.ignore_default_excludes=false',
    ...windowsSandboxFlags,
  ]
}

async function disabledMcpFlags(launcher: Launcher, cwd: string, signal: AbortSignal, flags: string[]) {
  // 空的 mcp_servers 表可能与已有配置合并。逐个禁用当前项目实际启用的服务。
  const { stdout } = await execute(launcher.file, [...launcher.args, ...flags, 'mcp', 'list', '--json'], {
    cwd, signal, windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024,
  }).catch(() => { throw new Error('无法读取 Codex MCP 配置，未启动会话') })
  const servers = JSON.parse(stdout)
  if (!Array.isArray(servers)) throw new Error('Codex MCP 配置格式无法识别')
  const overrides: string[] = []
  for (const server of servers) {
    if (server?.enabled === false) continue
    if (typeof server?.name !== 'string' || !/^[\w-]+$/.test(server.name)) {
      throw new Error('无法为本轮执行禁用当前 MCP 配置')
    }
    overrides.push('-c', 'mcp_servers.' + server.name + '.enabled=false')
  }
  return overrides
}

// 先在同一策略下执行一次无副作用的本机命令，沙盒不可用时避免消耗模型配额。
async function checkWindowsSandbox(launcher: Launcher, flags: string[], cwd: string, signal: AbortSignal, writing: boolean) {
  signal.throwIfAborted()
  const marker = 'workspace-sandbox-ready'
  const check = execute(launcher.file, [
    // sandbox 子命令不接受 exec 的 --sandbox 参数，用同一只读策略做本机预检。
    ...launcher.args, ...flags, ...(writing ? [] : ['-c', 'sandbox_mode="read-only"']), 'sandbox', '--',
    process.execPath, '-p', JSON.stringify(marker),
  ], { cwd, windowsHide: true, maxBuffer: 64 * 1024 })
  const stop = () => stopProcessTree(check.child)
  const timer = setTimeout(stop, 45_000)
  timer.unref()
  signal.addEventListener('abort', stop, { once: true })
  try {
    const { stdout } = await check
    if (stdout.trim() !== marker) throw new Error('沙盒未返回就绪标记')
  } catch (error) {
    const failure = error as Error & { stderr?: string }
    const detail = safeText(failure.stderr?.trim() || failure.message).slice(-600)
    const message = writing ? '写入沙盒未就绪，本轮未启动' : '只读沙盒未就绪，未调用模型'
    throw new Error('Codex Windows ' + message + '。' + detail)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

export function startCodexRun(input: RunInput) {
  return startRun(input)
}

export function startCodexWriteRun(input: WriteInput) {
  // 独立试作每次开启新线程；调用方先校验工作树登记、基准提交和当前状态。
  return startRun({ ...input, nativeSessionId: null }, input)
}

function startRun(input: RunInput, writing?: WriteReports): { done: Promise<RunResult>; cancel: () => void } {
  const controller = new AbortController()
  let child: ReturnType<typeof spawn> | undefined
  let stopping: Promise<boolean> | undefined
  const stop = (proc: ChildProcess) => stopping ??= stopProcessTree(proc)
  let cancelled = false
  let finished = false
  const cancel = () => {
    if (finished || cancelled) return
    cancelled = true
    controller.abort()
    if (child) void stop(child)
  }

  const done = (async (): Promise<RunResult> => {
    if (!isAbsolute(input.cwd)) throw new Error('项目目录必须是绝对路径')
    if (input.nativeSessionId !== null && !uuid.test(input.nativeSessionId)) throw new Error('原生会话 ID 无效')
    if (input.images !== undefined && (writing || input.nativeSessionId !== null)) {
      throw new Error('图片只能用于新建的只读评审。')
    }
    const images = input.images === undefined ? undefined : visualImages(input.images)
    const visualFiles = images?.map((_, i) => '0' + (i + 1) + '.png') ?? []
    const launcher = findLauncher('codex')
    if (!launcher) throw new Error('未找到 Codex CLI')
    const flags = images ? visualFlags : [...baseFlags, ...(writing ? writeFlags() : windowsSandboxFlags)]
    const mcpFlags = await disabledMcpFlags(launcher, input.cwd, controller.signal, flags)
    if (windows && !images) await checkWindowsSandbox(launcher, [...flags, ...mcpFlags], input.cwd, controller.signal, !!writing)
    // 评审方提供一次性目录并统一清理。文件名不接受客户端输入，冲突即停止，不允许覆盖已有文件。
    if (images) {
      for (const [index, file] of visualFiles.entries()) {
        controller.signal.throwIfAborted()
        await writeFile(join(input.cwd, file), images[index], {flag: 'wx', mode: 0o600, signal: controller.signal})
          .catch(() => { throw new Error('无法在临时评审目录内创建截图，未调用模型。') })
      }
    }
    if (cancelled) return { ok: false, cancelled: true }

    const modelFlags = input.codexModel ? ['--model', input.codexModel.model] : []
    // 0.160 的 exec/resume 子命令有自己的 -c 列表；只要非空，就会遮蔽外层权限和 MCP 设置。
    const effortFlags = input.codexModel?.reasoningEffort
      ? ['-c', 'model_reasoning_effort=' + JSON.stringify(input.codexModel.reasoningEffort)] : []
    // Codex 有拒读限制时保留原生沙盒；照常加载用户与项目的禁用命令规则。
    const execFlags = writing
      ? ['--json', '--cd', input.cwd]
      : ['--json', '--sandbox', 'read-only', '--cd', input.cwd, '--skip-git-repo-check']
    // resume 在自己的子命令范围解析模型参数；沙盒与工作目录仍由 exec 设置。
    const imageFlags = images ? ['--ephemeral', ...visualFiles.flatMap(file => ['--image', file])] : []
    const command = input.nativeSessionId
      ? ['exec', ...execFlags, 'resume', ...modelFlags, input.nativeSessionId]
      : ['exec', ...modelFlags, ...imageFlags, ...execFlags]
    const args = [...launcher.args, ...flags, ...mcpFlags, ...effortFlags, ...command, '-']
    const proc = spawn(launcher.file, args, { cwd: input.cwd, windowsHide: true, detached: !windows, stdio: 'pipe' })
    child = proc
    let pending = ''
    let stderr = ''
    let failure = ''
    let lastError = ''
    let sessionId = ''
    let turnStarted = false
    let completed = false
    let exitTimer: NodeJS.Timeout | undefined
    const exitTimeout = 'Codex 已返回结果，但进程在 30 秒内未正常退出。'
    let timeoutStop: Promise<boolean> | undefined
    let canVerify = !!writing
    let finalAnswer = false
    const openItems = new Map<string, string>()

    function fail(message: string) {
      if (failure) return
      failure = safeText(message).slice(0, 3000)
      void stop(proc)
    }
    // 先检查完整的错误事件。只提取 message 会把外层 429 等不同原因误当成模型权限问题。
    const model = input.codexModel?.model
    function reportedError(event: unknown, message: unknown, fallback: string) {
      const evidence = model && modelDenialEvidence(event, model)
      if (evidence) return evidence
      if (typeof message !== 'string') return fallback
      if (model && isModelDenied(message, model)) return 'Codex 返回了互相矛盾的错误信息，请检查执行记录。'
      return safeText(message).slice(0, 3000)
    }
    function consumeLine(line: string) {
      if (!line.trim() || failure || cancelled) return
      try {
        if (line.length > maxEventLength) throw new Error('Codex 事件超过大小限制')
        const event = JSON.parse(line)
        if (!event || typeof event.type !== 'string') throw new Error('缺少 Codex 事件类型')
        // 只对顺序完整的单个写入回合作特殊判断。多余事件或工具未结束均不能进入本机复核。
        if (completed) canVerify = false
        switch (event.type) {
          case 'thread.started':
            if (!uuid.test(event.thread_id) || (input.nativeSessionId && event.thread_id !== input.nativeSessionId) || (sessionId && sessionId !== event.thread_id)) {
              throw new Error('Codex 返回的会话 ID 与本次任务不匹配')
            }
            if (sessionId || turnStarted) canVerify = false
            sessionId = event.thread_id
            input.onSessionId(sessionId)
            break
          case 'turn.started':
            if (!sessionId || turnStarted) canVerify = false
            turnStarted = true
            input.onEvent({ kind: 'info', text: 'Codex 已开始处理' })
            break
          case 'turn.completed': {
            // 这一轮重连后已成功，后续退出问题不能再算作之前的拒绝。
            lastError = ''
            const usage = event.usage
            const validUsage = tokenCount(usage?.input_tokens) && tokenCount(usage?.output_tokens)
            if (!turnStarted || !finalAnswer || openItems.size || !validUsage) canVerify = false
            // 回合结束不等于进程正常退出。保留总时限，另外限制 CLI 的收尾时间。
            if (!completed && proc.exitCode === null && proc.signalCode === null) {
              exitTimer = setTimeout(() => {
                if (cancelled || failure || proc.exitCode !== null || proc.signalCode !== null) return
                if (!canVerify) return fail(exitTimeout)
                // 暂不设置 failure，继续解析管道尾部，防止覆盖迟到的错误或截断的 JSONL。
                timeoutStop = stop(proc)
              }, 30_000)
              exitTimer.unref()
            }
            if (!completed && writing?.onUsage && validUsage) {
              writing.onUsage({
                inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
                ...(tokenCount(usage.cached_input_tokens) ? { cachedInputTokens: usage.cached_input_tokens } : {}),
              })
            }
            completed = true
            break
          }
          case 'turn.failed':
            fail(reportedError(event, event.error?.message ?? event.message,
              event.error || event.status || event.code ? 'Codex 回合失败' : lastError || 'Codex 回合失败'))
            break
          case 'error':
            canVerify = false
            // 回合中允许 CLI 自动重连，完成后才到达的错误不能被之前的成功掩盖。
            lastError = reportedError(event, event.message ?? event.error?.message, 'Codex 报告错误')
            input.onEvent({ kind: 'error', text: model && isModelDenied(lastError, model) ? modelDeniedMessage(model) : lastError })
            if (completed) fail(lastError)
            break
          case 'item.started':
          case 'item.updated':
          case 'item.completed': {
            const item = event.item
            if (canVerify) {
              if (!turnStarted || typeof item?.type !== 'string' || item.type === 'error') canVerify = false
              if (event.type === 'item.started') {
                if (typeof item?.id !== 'string' || !item.id || item.id.length > 256 || openItems.size >= 128 ||
                  openItems.has(item.id)) canVerify = false
                else openItems.set(item.id, item.type)
              } else if (event.type === 'item.completed') {
                if (openItems.has(item?.id) && openItems.get(item.id) !== item.type) canVerify = false
                openItems.delete(item?.id)
                if (item?.type === 'command_execution' && !Number.isSafeInteger(item.exit_code)) canVerify = false
              }
              finalAnswer = event.type === 'item.completed' && item?.type === 'agent_message' &&
                typeof item.text === 'string' && !!item.text.trim()
            }
            // CLI 0.160 会在 code_mode_only 模型开始回合前报告已按要求关闭工具。
            // 只识别这条本机启动提示，仍须收到有效的模型回复、完成事件和正常退出。
            if (images && sessionId && !turnStarted && !completed && event.type === 'item.completed'
              && item?.type === 'error' && typeof item.message === 'string'
              && item.message.startsWith('Code Mode is unavailable because code-mode host is disabled.')) {
              input.onEvent({ kind: 'info', text: '图片评审已禁用代码工具。' })
              break
            }
            // 即使原生版本暴露了未预料到的工具，也不采纳使用过工具的视觉评审。
            if (images && item?.type !== 'agent_message' && item?.type !== 'reasoning') {
              fail('图片评审包含非文本操作，已停止并丢弃结果。')
              break
            }
            if (event.type === 'item.updated') break
            if (item?.type === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string') {
              input.onEvent({ kind: 'assistant', text: safeText(item.text) })
            } else if (item?.type === 'command_execution') {
              const phase = event.type === 'item.started' ? '执行命令' : '命令结束'
              const status = typeof item.exit_code === 'number' ? '（退出码 ' + item.exit_code + '）' : ''
              const command = safeText(String(item.command ?? '')).slice(0, 1500)
              input.onEvent({ kind: 'tool', text: phase + status + ' ' + command })
              if (event.type === 'item.completed' && typeof item.command === 'string' && command && Number.isSafeInteger(item.exit_code)) {
                writing?.onCommand?.({ command, exitCode: item.exit_code })
              }
            }
            break
          }
          default:
            canVerify = false
        }
      } catch (error) {
        fail(error instanceof SyntaxError ? 'Codex 输出了无效的 JSONL 事件' : String(error instanceof Error ? error.message : error))
      }
    }
    return await new Promise<RunResult>((resolve) => {
      const timer = setTimeout(() => fail('Codex 运行超过 15 分钟'), 15 * 60 * 1000)
      timer.unref()
      let drainTimer: NodeJS.Timeout | undefined
      proc.stdout.setEncoding('utf8')
      proc.stderr.setEncoding('utf8')
      proc.stdout.on('data', (chunk: string) => {
        if (failure || cancelled) return
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()!
        for (const line of lines) consumeLine(line)
        if (pending.length > maxEventLength) fail('Codex 事件超过大小限制')
      })
      proc.stdout.once('end', () => {
        // JSONL 最后一行可以没有换行符，必须等到 EOF 才能判定其是否完整。
        consumeLine(pending)
        pending = ''
      })
      proc.stdout.on('error', () => fail('读取 Codex 标准输出失败。'))
      proc.stderr.on('error', () => fail('读取 Codex 诊断输出失败。'))
      proc.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192) })
      proc.once('error', error => { failure ||= safeText(error.message) })
      proc.once('exit', () => {
        clearTimeout(timer)
        clearTimeout(exitTimer)
        // 后代可能持有继承的管道，使 close 长时间不触发。先给尾部事件留出排空时间。
        // 仅诊断管道被占用不影响退出码。事件流未结束则不能确认本轮完整。
        drainTimer = setTimeout(() => {
          if (!proc.stdout.readableEnded) fail('Codex 已退出，但标准输出未结束，无法确认结果完整。')
          proc.stdout.destroy()
          proc.stderr.destroy()
        }, 1000)
        drainTimer.unref()
      })
      proc.once('close', async (code, signal) => {
        clearTimeout(timer)
        clearTimeout(exitTimer)
        clearTimeout(drainTimer)
        const treeStopped = timeoutStop && await timeoutStop
        if (cancelled) return resolve({ ok: false, cancelled: true })
        if (timeoutStop) {
          const killed = windows ? code === 1 : signal === 'SIGKILL'
          const verify = treeStopped && killed && canVerify && !failure && proc.stdout.readableEnded && completed && !!sessionId
          return resolve({ ok: false, cancelled: false, error: failure || exitTimeout, ...(verify && { exitTimedOut: true }) })
        }
        if (!failure && code === 0 && proc.stdout.readableEnded && completed && sessionId) return resolve({ ok: true, cancelled: false })
        const reason = code === 0 ? 'Codex 未返回完整的会话与完成事件' : 'Codex 异常退出（' + (signal || code) + '）'
        resolve({ ok: false, cancelled: false, error: failure || lastError || safeText(stderr.trim()).slice(-3000) || reason })
      })
      proc.stdin.on('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') fail(error.message)
      })
      proc.stdin.end(input.prompt, 'utf8')
    })
  })().catch((error): RunResult => ({
    ok: false, cancelled, ...(cancelled ? {} : { error: safeText(String(error instanceof Error ? error.message : error)).slice(0, 3000) }),
  })).finally(() => { finished = true })
  return { done, cancel }
}

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
