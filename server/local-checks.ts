import { Worker } from 'node:worker_threads'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { checkVersion, type LocalReport } from '../shared/local-checks.ts'
import { checkKey, compareIssues, previousIssues, type CheckRef, type FollowUp } from '../shared/follow-up.ts'
import { markdownCases } from '../shared/markdown-cases.ts'
import { evaluateSource } from './acceptance.ts'
import { baseFiles, gitObject, snapshotHash, type CandidateSnapshot } from './competition-diff.ts'
import { excludeProjectPath, sensitiveContents } from './project-scope.ts'

type Checks = LocalReport['checks']
export type CheckInput = {file: string; before: Buffer | null; after: Buffer | null; skipPage?:boolean}
const fileLimit = 256 * 1024
const totalLimit = 2 * 1024 * 1024
const fileCount = 32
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
    } else if ((entry?.size ?? 0) > fileLimit || (after?.length ?? 0) > fileLimit || remaining < size || inputs.length >= fileCount) {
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

function validSnapshot(snapshot:CandidateSnapshot) {
  return snapshotHash(snapshot.baseCommit, snapshot.files) === snapshot.hash &&
    snapshot.files.every(f => f.status === 'deleted' ? f.hash === null && f.content === null
      : f.content && createHash('sha256').update(f.content).digest('hex') === f.hash)
}

// 缓存只保存固定文案、路径与检查结果。版本、基准、改动字节任何一项改变都要重测。
const reports = new Map<string, Omit<LocalReport,'slot'>>()
export async function inspectResult(project: string, snapshot: CandidateSnapshot, slot: string,
  signal?: AbortSignal, {refresh = false}: {refresh?: boolean} = {}): Promise<LocalReport> {
  signal?.throwIfAborted()
  const key = checkVersion + ':' + snapshot.hash
  const valid = validSnapshot(snapshot)
  const found = valid ? reports.get(key) : undefined
  const previous = found && {...found, slot}
  if (previous && !refresh) return previous
  let report: LocalReport = {version:checkVersion, slot, snapshotHash:snapshot.hash, checks:[], checkedAt:new Date().toISOString()}
  try {
    if (!valid || !snapshot.files.length) throw Error()
    report.checks = await inspect(project, snapshot, signal)
    signal?.throwIfAborted()
    if (!report.checks.length) throw Error()
    // 用户明确复查时重新运行检查。原来失败的项这次若没测到，仍应提示尚未核实。
    report = rechecked(report, previous)
    if (!found && reports.size >= 48) reports.delete(reports.keys().next().value!)
    reports.set(key, report)
  } catch {
    signal?.throwIfAborted()
    report.checks = [skipped('', '这次没能检查完，请稍后刷新再试。')]
    return rechecked(report, previous)
  }
  return report
}

function unverified({file,id,label}:CheckRef):Checks[number] {
  return {file,id,label,status:'skip',unverified:true,detail:'这次没能核实上次的问题，请再检查这个文件。'}
}

function knownPath(file:string) {
  return file.length <= 512 && file.isWellFormed() && !/[\x00-\x1f\ufffd\\:]/.test(file) &&
    !file.split('/').some(part => !part || part === '.' || part === '..') && !excludeProjectPath(file)
}

// 只读新任务锁定的基准和最终快照。就算助手没改这个文件，也要核实原来的问题。
async function knownInputs(project:string, baseCommit:string, requested:Map<string,Set<string>>,
  signal?:AbortSignal, snapshot?:CandidateSnapshot) {
  const inputs:CheckInput[] = []
  if (!requested.size || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) ||
      snapshot && (snapshot.baseCommit !== baseCommit || !validSnapshot(snapshot))) return inputs
  const changes = new Map(snapshot?.files.map(f => [f.path,f]))
  if (snapshot && changes.size !== snapshot.files.length) return inputs
  const files = [...requested.keys()].slice(0,fileCount)
  const entries = await baseFiles(project,baseCommit,files)
  const blobs = new Map<string,Buffer>()
  let remaining = totalLimit
  for (const file of files) {
    signal?.throwIfAborted()
    const entry = entries.get(file)
    const change = changes.get(file)
    if (!entry || !['100644','100755'].includes(entry.mode) || !Number.isSafeInteger(entry.size) ||
        entry.size < 0 || entry.size > fileLimit) continue
    if (change && (change.status !== 'modified' || !['100644','100755'].includes(change.mode) ||
        !change.content || change.content.length > fileLimit)) continue
    const size = entry.size + (change?.content?.length ?? 0)
    if (size > remaining) continue
    remaining -= size
    let original = blobs.get(entry.oid)
    if (!original) {
      original = await gitObject(project,['cat-file','blob',entry.oid],fileLimit).catch(() => undefined)
      if (!original || original.length !== entry.size || sensitiveContents(original)) continue
      blobs.set(entry.oid,original)
    }
    const after = change?.content ?? original
    if (after.includes(0) || !isUtf8(after) || (change && sensitiveContents(after))) continue
    // 不以含错的旧文件抵消当前的错误。只检查语法时也不需要运行网页交互示例。
    const skipPage = ![...requested.get(file)!].some(id => id.startsWith('jobs-'))
    inputs.push({file,before:null,after,skipPage})
  }
  return inputs
}

export async function inspectKnown(project:string, baseCommit:string, issues:CheckRef[],
  signal?:AbortSignal, snapshot?:CandidateSnapshot):Promise<Checks> {
  signal?.throwIfAborted()
  const seen = new Set<string>()
  const ambiguous = new Set<string>()
  for (const issue of issues) {
    const key = checkKey(issue)
    if (issue.ambiguous || seen.has(key)) ambiguous.add(key)
    seen.add(key)
  }
  const requested = new Map<string,Set<string>>()
  for (const {file,id} of issues) {
    if (ambiguous.has(checkKey({file,id})) || !id || !knownPath(file)) continue
    const ids = requested.get(file) ?? new Set<string>()
    ids.add(id)
    requested.set(file,ids)
  }
  // 与普通检查共用隔离执行器，但不读写它的快照缓存。
  const results = new Map<string,Checks[number]>()
  try {
    const inputs = await knownInputs(project,baseCommit,requested,signal,snapshot)
    const checks = await checkInWorker(inputs,signal)
    signal?.throwIfAborted()
    const markdown = inputs.find(input => input.file === 'task-count.mjs' && requested.get(input.file)?.has('markdown-count'))
    if (markdown) checks.push(await markdownCheck(markdown))
    for (const item of checks) {
      const key = checkKey(item)
      if (results.has(key) || item.status === 'skip') results.set(key,unverified(item))
      else if (item.id === 'syntax' && item.status === 'fail') {
        results.set(key,{...item,detail:'这个文件仍有格式或语法问题，可能无法正常打开。',
          fix:'检查文件中的语法和格式，修好后再复查。'})
      } else results.set(key,item)
    }
  } catch { /* 读取或隔离检查未完成时，下面逐条标为尚未核实。 */ }
  signal?.throwIfAborted()
  // 起点记录按来源顺序存储。歧义项也逐个占位，避免后面的结果错位。
  return issues.map(issue => {
    const key = checkKey(issue)
    return ambiguous.has(key) ? unverified(issue) : results.get(key) ?? unverified(issue)
  })
}

// 已知项只计一次。任一检查确实失败时，不允许另一份结果把失败覆盖成通过或跳过。
export function combineKnown(report:LocalReport, checks:Checks):LocalReport {
  if (!checks.length) return report
  const merged = new Map<string,Checks[number]>()
  for (const item of checks) {
    const key = checkKey(item)
    const old = merged.get(key)
    if (old?.status !== 'fail') merged.set(key,old && item.status !== 'fail' ? unverified(item) : item)
  }
  const seen = new Set<string>()
  const rest = report.checks.filter(item => {
    const key = checkKey(item)
    const known = merged.get(key)
    if (!known) return true
    if (item.status === 'fail' && known.status !== 'fail') merged.set(key,item)
    else if (seen.has(key) && known.status !== 'fail') merged.set(key,unverified(item))
    seen.add(key)
    return false
  })
  return {...report,checks:[...rest,...merged.values()]}
}

// 上次的失败项不能靠删掉文件、改名或让测试跑不起来就变成“已解决”。
export function rechecked(current: LocalReport, previous?: LocalReport): LocalReport {
  if (!previous || previous.slot !== current.slot || previous.version !== current.version) return current
  return retainIssues(current,previousIssues(previous))
}

function retainIssues(current:LocalReport, issues:CheckRef[]) {
  if (!issues.length) return current
  const missing = new Map(compareIssues(issues,current).filter(item => item.status === 'skip').map(c => [checkKey(c),c]))
  if (!missing.size) return current
  // 重复记录里仍有明确失败时保留失败本身，不用“没测到”把问题盖掉。
  const checks = current.checks.filter(c => c.status === 'fail' || !missing.has(checkKey(c)))
  return {...current, checks: [...checks, ...Array.from(missing.values(),({file, id, label}) =>
    ({file, id, label, status:'skip' as const, unverified:true, detail:'上次发现了问题，这次没有测到，暂时不能确认已修好。'}))]}
}

// 续改有独立的来源凭据，原 B 也可能成为新 A。每轮都检查来源和上一轮，避免先修好后删除被漏掉。
export function checkRound(current:LocalReport, previous?:LocalReport, source?:FollowUp) {
  const latest = rechecked(current,previous)
  if (!source || current.slot !== 'A' || current.version !== source.version) return latest
  return retainIssues(latest,source.issues)
}

export function localFindings(report: LocalReport) {
  return report.checks.filter(c => c.status === 'fail' && c.fix && c.file)
    .slice(0,5).map(c => ({file:c.file, problem:c.detail, fix:c.fix!}))
}
