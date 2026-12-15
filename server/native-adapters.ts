import { AgentRegistry, modelRefusalWindow, type AgentAdapter } from './agents.ts'
import { pairStore } from './pair-store.ts'
import { detectRuntimes, startCodexRun, startCodexWriteRun } from './native.ts'
import type { ModelConfig, ModelOption } from '../shared/agents.ts'
import { readCodexCatalog } from './model-catalog.ts'
import { readCodexModel } from './settings.ts'

interface NativeOptions {
  runtimes: Awaited<ReturnType<typeof detectRuntimes>>
  codexModel?: ModelConfig
  models?: ModelOption[]
  startRun?: typeof startCodexRun
  startWrite?: typeof startCodexWriteRun
}

export function nativeAgents({ runtimes, codexModel, models = [], startRun = startCodexRun,
  startWrite = startCodexWriteRun }: NativeOptions) {
  const available = runtimes.codex.installed
  const codex: AgentAdapter = {
    info: {
      ...runtimes.codex, id: 'codex', name: 'Codex', defaultModel: codexModel ?? null, models: available ? models : [],
      capabilities: {
        readOnly: available, imageInput: available, write: available, resume: available, streaming: available,
        cancellation: available, usage: available, interactiveApproval: false,
      },
    },
    start(request, config) {
      const { mode, ...common } = request
      const input = { cwd: common.cwd, prompt: common.prompt, onSessionId: common.onSessionId,
        onEvent: common.onEvent, codexModel: config ?? undefined }
      if (mode === 'readOnly') return startRun({ ...input, nativeSessionId: request.nativeSessionId,
        ...(request.images !== undefined && {images: request.images}) })
      return startWrite({ ...input, onCommand: request.onCommand, onUsage: request.onUsage })
    },
  }
  // agy 只调用版本探测。没有可验证的读写权限和续接协议前，不给它注册执行入口。
  const antigravity: AgentAdapter = {
    info: {
      ...runtimes.antigravity, id: 'antigravity', name: 'Antigravity', defaultModel: null, models: [],
      capabilities: { readOnly: false, write: false, resume: false, streaming: false,
        cancellation: false, usage: false, interactiveApproval: false },
    },
  }
  return new AgentRegistry('codex', [codex, antigravity])
}

export async function detectAgents(dataDir: string) {
  const [runtimes, codexModel, models] = await Promise.all([detectRuntimes(), readCodexModel(dataDir), readCodexCatalog()])
  const agents = nativeAgents({ runtimes, codexModel, models })
  const refused = pairStore(dataDir).recentRefusals(Date.now() - modelRefusalWindow)
  for (const record of refused) {
    if (record?.writer && typeof record.finishedAt === 'string') {
      agents.noteRefusal(record.writer, record.error, Date.parse(record.finishedAt))
    }
  }
  return agents
}
