import { Worker } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { checkVersion, type LocalReport } from '../shared/local-checks.ts'
import { markdownCases } from '../shared/markdown-cases.ts'
import { evaluateSource } from './acceptance.ts'
import { baseFiles, gitObject, snapshotHash, type CandidateSnapshot } from './competition-diff.ts'
import { excludeProjectPath, sensitiveContents } from './project-scope.ts'

type Checks = LocalReport['checks']
export type CheckInput = {file: string; before: Buffer | null; after: Buffer | null}
const fileLimit = 256 * 1024
const totalLimit = 2 * 1024 * 1024
const skipped = (file: string, detail: string): Checks[number] =>
  ({file, id:'file', label:'检查文件', status:'skip', detail})

async function checkInWorker(inputs: CheckInput[], signal?: AbortSignal): Promise<Checks> {
  if (!inputs.length) return []
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./local-check-worker.ts', import.meta.url), {
    workerData: inputs, execArgv: [], env: {},
    resourceLimits: {maxOldGenerationSizeMb:128, maxYoungGenerationSizeMb:16},
  })
  const result = Promise.withResolvers<Checks>()
  const stop = () => result.reject(new Error('检查没有完成。'))
  const timer = setTimeout(stop, 6500)
  signal?.addEventListener('abort', stop, {once:true})
  worker.once('message', result.resolve)
  worker.once('error', stop)
  worker.once('exit', stop)
  try { return await result.promise }
  finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    await worker.terminate()
  }
}

async function markdownCheck(input: CheckInput): Promise<Checks[number]> {
  const file = input.file
  const item = {file, id:'markdown-count', label:'统计 Markdown 任务'}
  try {
    if (!input.after || input.after.length > 65536 || input.after.includes(0)) throw Error()
    const source = new TextDecoder('utf8', {fatal:true}).decode(input.after)
    const results = await evaluateSource(source, {modulePath:file, exportName:'countTasks', cases:markdownCases})
    if (results.length !== markdownCases.length) throw Error()
    const failed = results.findIndex(c => c.status !== 'passed')
    if (failed === -1) return {...item, status:'pass', detail:results.length + ' 个计数示例都符合预期。'}
    if (results[failed].status === 'failed') {
      return {...item, status:'fail', detail:'「' + markdownCases[failed].name + '」的计数不对。',
        fix:'检查 countTasks 对这个例子的处理，保留原有输入输出格式。'}
    }
  } catch { /* 运行环境不支持或超时时，不把错误当作业务问题。 */ }
  return {...item, status:'skip', detail:'没能完整跑完计数示例，请查看文件和导出函数。'}
}

async function inspect(project: string, snapshot: CandidateSnapshot, signal?: AbortSignal) {
  let remaining = totalLimit
  const checks: Checks = []
  const files = snapshot.files
  const inputs: CheckInput[] = []
  const entries = await baseFiles(project, snapshot.baseCommit, files.filter(f => f.status !== 'added').map(f => f.path))
  // 限制文件、总量和进程耗时。旧文件只读基准提交，不读可能已经被改动的原目录。
  for (const {path:file, status, content:after} of files) {
    signal?.throwIfAborted()
    const entry = entries.get(file)
    const size = (entry?.size ?? 0) + (after?.length ?? 0)
    if (file.length > 512 || excludeProjectPath(file) || (after && sensitiveContents(after))) {
      checks.push(skipped('', '本地配置或不适合读取的文件已跳过。'))
    } else if ((entry?.size ?? 0) > fileLimit || (after?.length ?? 0) > fileLimit || remaining < size || inputs.length >= 32) {
      checks.push(skipped(file, '超出单次检查范围，这份文件没有测。'))
    } else if (status !== 'added' && (!entry || !['100644','100755'].includes(entry.mode))) {
      checks.push(skipped(file, '没有找到能用来对照的原文件。'))
    } else {
      remaining -= size
      const before = entry ? await gitObject(project, ['cat-file','blob',entry.oid], fileLimit) : null
      if (before && sensitiveContents(before)) checks.push(skipped(file, '原文件可能有私密信息，已跳过。'))
      else inputs.push({file, before, after})
    }
  }
  checks.push(...await checkInWorker(inputs, signal))
  signal?.throwIfAborted()
  const markdown = inputs.find(input => input.file === 'task-count.mjs' && input.after)
  if (markdown) checks.push(await markdownCheck(markdown))
  return checks
}

// 缓存只保存固定文案、路径与检查结果。版本、基准、改动字节任何一项改变都要重测。
const reports = new Map<string, Omit<LocalReport,'slot'>>()
export async function inspectResult(project: string, snapshot: CandidateSnapshot, slot: string,
  signal?: AbortSignal): Promise<LocalReport> {
  signal?.throwIfAborted()
  const key = checkVersion + ':' + snapshot.hash
  const valid = snapshotHash(snapshot.baseCommit, snapshot.files) === snapshot.hash &&
    snapshot.files.every(f => f.status === 'deleted' ? f.hash === null && f.content === null
      : f.content && createHash('sha256').update(f.content).digest('hex') === f.hash)
  const found = valid && reports.get(key)
  if (found) return {...found, slot}
  const report: LocalReport = {version:checkVersion, slot, snapshotHash:snapshot.hash, checks:[], checkedAt:new Date().toISOString()}
  try {
    if (!valid || !snapshot.files.length) throw Error()
    report.checks = await inspect(project, snapshot, signal)
    signal?.throwIfAborted()
    if (!report.checks.length) throw Error()
    if (reports.size >= 48) reports.delete(reports.keys().next().value!)
    reports.set(key, report)
  } catch {
    signal?.throwIfAborted()
    report.checks = [skipped('', '这次没能检查完，请稍后刷新再试。')]
  }
  return report
}

// 上次的失败项不能靠删掉文件、改名或让测试跑不起来就变成“已解决”。
export function rechecked(current: LocalReport, previous?: LocalReport): LocalReport {
  if (!previous || previous.slot !== current.slot || previous.version !== current.version) return current
  const missing = previous.checks.filter(item => item.status === 'fail' &&
    !current.checks.some(c => c.id === item.id && c.file === item.file && c.status !== 'skip'))
  if (!missing.length) return current
  const checks = current.checks.filter(c => !missing.some(m => m.file === c.file && m.id === c.id))
  return {...current, checks: [...checks, ...missing.map(({file, id, label}) =>
    ({file, id, label, status:'skip' as const, unverified:true, detail:'上次发现了问题，这次没有测到，暂时不能确认已修好。'}))]}
}

export function localFindings(report: LocalReport) {
  return report.checks.filter(c => c.status === 'fail' && c.fix && c.file)
    .slice(0,5).map(c => ({file:c.file, problem:c.detail, fix:c.fix!}))
}
