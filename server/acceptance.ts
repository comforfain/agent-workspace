import { createHash, randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { AcceptanceLane, AcceptanceRun, AcceptanceSuite, CaseResult } from '../shared/acceptance.ts'
import { assertAcceptancePath, captureSnapshot, type CandidateSnapshot } from './competition-diff.ts'
import type { Candidate } from './competition-store.ts'
import { httpError, inputString } from './http-input.ts'
import type { Task } from './task-store.ts'
import { checkedWorkspace, desktopPlan, type WorktreePlan } from './worktrees.ts'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

function checkValue(value: unknown, depth = 0): void {
  if (depth > 32) throw httpError(400, '用例数据嵌套不能超过 32 层。')
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) return
  if (typeof value !== 'object') throw httpError(400, '参数和预期值必须是有效的 JSON，数字须为有限值。')
  for (const child of Object.values(value)) checkValue(child, depth + 1)
}

export function parseSuite(value: unknown): AcceptanceSuite {
  const modulePath = inputString(value, 'modulePath', 512)
  assertAcceptancePath(modulePath)
  const exportName = inputString(value, 'exportName', 128)
  if (!/^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(exportName)) throw httpError(400, '请填写有效的导出函数名。')
  const rows = (value as { cases?: unknown }).cases
  if (!Array.isArray(rows) || !rows.length || rows.length > 64) throw httpError(400, '请提供 1 至 64 个验收用例。')
  const names = new Set<string>()
  const cases = rows.map(row => {
    const name = inputString(row, 'name', 100)
    if (names.has(name)) throw httpError(400, '用例名称不能重复。')
    names.add(name)
    if (!Array.isArray(row.args) || row.args.length > 16 || !Object.hasOwn(row, 'expected')) {
      throw httpError(400, '每例需要 args 参数数组（最多 16 项）和 expected 预期值。')
    }
    checkValue(row.args)
    checkValue(row.expected)
    return { name, args: row.args, expected: row.expected }
  })
  const suite = { modulePath, exportName, cases }
  if (Buffer.byteLength(JSON.stringify(suite)) > 65536) throw httpError(400, '整套验收用例不能超过 64 KiB。')
  return suite
}

// 每一路独占一个工作线程，独立于 QuickJS 的中断检查再设置总时限。
export async function evaluateSource(source: string, suite: AcceptanceSuite): Promise<CaseResult[]> {
  const worker = new Worker(new URL('./acceptance-worker.ts', import.meta.url), {
    workerData: { source, suite }, execArgv: [], env: {},
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
  })
  const { promise, resolve, reject } = Promise.withResolvers<CaseResult[]>()
  const timer = setTimeout(() => reject(new Error('该工作区验收超时，已停止执行。')), 5000)
  worker.once('message', (message: { results: CaseResult[] } | { error: string }) => {
    if ('error' in message) reject(new Error(message.error))
    else resolve(message.results)
  })
  worker.once('error', () => reject(new Error('隔离执行器发生异常，无法完成验收。')))
  worker.once('exit', () => reject(new Error('隔离执行器提前退出。')))
  try { return await promise }
  finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}

export interface CapturedRun {
  run: AcceptanceRun
  snapshots: Map<string, CandidateSnapshot>
}

export function candidatePlan(task: Task, project: string, dataDir: string, desktopRoot: string, candidate: Candidate): WorktreePlan {
  const workspace = task.workspaces.find(w => w.slot === candidate.slot)
  const plan = candidate.kind === 'fusion' ? desktopPlan(desktopRoot, task.id, project, 'C')
    : workspace && checkedWorkspace(dataDir, desktopRoot, project, task.id, workspace)
  if (!plan || candidate.path !== plan.path || candidate.branch !== plan.branch) {
    throw httpError(409, '工作区路径或分支与本任务不匹配。')
  }
  return plan
}

export function snapshotSource(snapshot: CandidateSnapshot, modulePath: string): string {
  const file = snapshot.files.find(file => file.path === modulePath)
  if (!file?.content) throw httpError(409, '候选变更中缺少指定的验收模块。')
  if (file.content.length > 65536) throw httpError(409, '验收模块超过 64 KiB。')
  if (file.content.includes(0)) throw httpError(409, '验收模块包含空字节。')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.content) }
  catch { throw httpError(409, '验收模块必须使用 UTF-8 编码。') }
}

export async function runAcceptance(task: Task, project: string, dataDir: string, suite: AcceptanceSuite,
  candidates: Candidate[], desktopRoot: string, id: string = randomUUID()): Promise<CapturedRun> {
  const snapshots = new Map<string, CandidateSnapshot>()
  const lanes = await Promise.all(candidates.map(async candidate => {
    const start = performance.now()
    const lane: AcceptanceLane = {
      slot: candidate.slot, candidateId: candidate.id, executionId: candidate.executions.at(-1)!.id,
      sourceHash: null, elapsedMs: 0, passed: 0, results: [],
    }
    try {
      const plan = candidatePlan(task, project, dataDir, desktopRoot, candidate)
      const data = await captureSnapshot(project, plan, task.baseCommit)
      // 执行器直接使用快照内的字节，杜绝校验与执行分别打开磁盘文件导致的版本偏移。
      const manifest = {
        id: randomUUID(), hash: data.hash, baseCommit: data.baseCommit,
        files: data.files.map(({ content, ...file }) => ({ ...file, size: content?.byteLength ?? 0 })),
      }
      snapshots.set(manifest.id, data)
      lane.snapshot = manifest
      const source = snapshotSource(data, suite.modulePath)
      lane.sourceHash = hash(source)
      lane.results = await evaluateSource(source, suite)
      lane.passed = lane.results.filter(row => row.status === 'passed').length
    } catch (error) {
      lane.error = error instanceof Error ? error.message.slice(0, 500) : '工作区验收失败。'
    }
    lane.elapsedMs = Math.round(performance.now() - start)
    return lane
  }))
  return { run: { id, suite, suiteHash: hash(JSON.stringify(suite)), finishedAt: new Date().toISOString(), lanes }, snapshots }
}
