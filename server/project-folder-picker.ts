import {execFile, type ExecFileOptionsWithBufferEncoding} from 'node:child_process'
import {win32} from 'node:path'
import {promisify} from 'node:util'
import {isWindowsProjectPath} from '../shared/project-name.ts'
import {httpError} from './http-input.ts'

export type ProjectFolderPicker = (signal: AbortSignal) => Promise<string | null>
type Launcher = (file: string, args: string[], options: ExecFileOptionsWithBufferEncoding) => Promise<Buffer>
const manualEntry = '没能选取文件夹。请在文件资源管理器中复制并粘贴完整路径。'

// 路径只从系统选择框返回，不把浏览器传入的文字拼进命令。直接输出 UTF-8 字节，避开系统代码页。
const script = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  'if (-not [System.Environment]::UserInteractive) { throw "No interactive desktop" }',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  // 后台进程没有可见的主窗口。用光标所在屏幕上的透明窗体承载选择框，避免它落到浏览器后面。
  '$owner = [System.Windows.Forms.Form]::new()',
  '$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()',
  'try {',
  '  $area = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea',
  '  $owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
  '  $owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
  '  $owner.SetBounds([int]($area.Left + $area.Width / 2), [int]($area.Top + $area.Height / 2), 1, 1)',
  '  $owner.ShowInTaskbar = $false',
  '  $owner.Opacity = 0',
  '  $owner.TopMost = $true',
  '  $owner.Show()',
  '  $owner.Activate()',
  "  $dialog.Description = '选择项目文件夹或新项目的保存位置'",
  '  $dialog.ShowNewFolderButton = $false',
  '  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
  '    $bytes = [System.Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)',
  '    [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)',
  "  } else { [Console]::Out.Write('cancel') }",
  '} finally { $dialog.Dispose(); $owner.Dispose() }',
].join('\n')

export function makeProjectFolderPicker(launch: Launcher, environment = process.env): ProjectFolderPicker {
  const root = environment.SystemRoot || 'C:\\Windows'
  const system = win32.join(root, 'System32')
  const directory = win32.join(system, 'WindowsPowerShell', 'v1.0')
  const executable = win32.join(directory, 'powershell.exe')
  // 不到工作目录中找可执行文件、模块或 DLL，也不继承工作台凭据。
  const env = Object.fromEntries(Object.entries(environment).filter(([name]) =>
    /^(SystemRoot|SystemDrive|WINDIR|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|USERNAME|USERDOMAIN|COMPUTERNAME|HOMEDRIVE|HOMEPATH)$/i.test(name)))
  env.Path = system + ';' + root
  env.PSModulePath = win32.join(directory, 'Modules')
  let active = false

  return async signal => {
    if (signal.aborted) return null
    if (!/^[A-Za-z]:\\/.test(root) || win32.normalize(root) !== root || /[\0\r\n;]/.test(root)) {
      throw httpError(409, manualEntry)
    }
    if (active) throw httpError(409, '正在选择文件夹。请先完成或关闭已打开的选择窗口。')
    active = true
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), 120_000)
    // 超时和浏览器断开都直接终止承载选择框的 PowerShell 进程。
    const stop = AbortSignal.any([signal, timeout.signal])
    try {
      const bytes = await launch(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
        cwd: directory, env, shell: false, windowsHide: true, encoding: 'buffer', maxBuffer: 32 * 1024,
        signal: stop, killSignal: 'SIGKILL',
      })
      stop.throwIfAborted()
      const path = new TextDecoder('utf-8', {fatal:true}).decode(bytes)
      if (path === 'cancel') return null
      if (isWindowsProjectPath(path)) return path
    } catch {
      if (signal.aborted) return null
      if (timeout.signal.aborted) throw httpError(408, '选择文件夹超时了。请重新选择，或直接粘贴文件夹路径。')
    } finally {
      clearTimeout(timer)
      active = false
    }
    throw httpError(409, manualEntry)
  }
}

export function createProjectFolderPicker(): ProjectFolderPicker | undefined {
  if (process.platform !== 'win32') return undefined
  const run = promisify(execFile)
  return makeProjectFolderPicker(async (file, args, options) => (await run(file, args, options)).stdout)
}
