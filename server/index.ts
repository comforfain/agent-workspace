import { access, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createApp } from './app.ts'
import { detectAgents } from './native-adapters.ts'
import { Store } from './store.ts'
import { inspectTrialImage } from './project-trial-docker.ts'
import { canStartDesktop, startDesktop } from './docker-desktop.ts'
import { createProjectFolderPicker } from './project-folder-picker.ts'
import { createProjectOpener } from './project-location.ts'

async function main() {
  const port = Number(process.env.AGENT_WORKSPACE_PORT ?? 4317)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本地服务端口无效。')
  const appData = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
    : (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'))
  const dataDir = resolve(process.env.AGENT_WORKSPACE_DATA_DIR || join(appData, 'AgentWorkspace'))
  const staticRoot = fileURLToPath(new URL('../dist/', import.meta.url))
  try { await access(join(staticRoot, 'index.html')) }
  catch { throw new Error('网页尚未构建，请运行 npm start。') }

  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(dataDir, 'instance.sqlite'))
  // 操作系统会在服务退出后释放 SQLite 锁，重启时无需删除旧锁文件。
  try { lock.exec('BEGIN EXCLUSIVE') }
  catch (error) {
    lock.close()
    if ((error as { errcode?: number }).errcode === 5) throw new Error('已有工作台正在使用这个数据目录。')
    throw error
  }
  let store: Store | undefined
  try {
    const agents = await detectAgents(dataDir)
    store = new Store(join(dataDir, 'workspace.sqlite'))
    const app = await createApp({
      store, defaultProjectPath: process.argv[2] ? resolve(process.argv[2]) : undefined, agents, staticRoot, dataDir,
      pickFolder: createProjectFolderPicker(), openFolder: createProjectOpener(),
      desktopRoot: join(homedir(), '.codex', 'worktrees'),
      environmentProbes: {trialImage: inspectTrialImage, desktop: {available: canStartDesktop, start: startDesktop}},
    })
    app.addHook('onClose', async () => { store!.close(); lock.close() })
    const address = await app.listen({ host: '127.0.0.1', port })
    console.log(`Agent Workspace  ${address}\n本地数据  ${dataDir}`)
    const stop = () => { void app.close().catch((error) => { console.error(error); process.exitCode = 1 }) }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  } catch (error) {
    store?.close()
    lock.close()
    throw error
  }
}

main().catch((error: Error) => {
  console.error(error.message)
  process.exitCode = 1
})
