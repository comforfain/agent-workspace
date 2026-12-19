import {createHash, randomUUID} from 'node:crypto'
import {lstat, realpath} from 'node:fs/promises'
import {join, relative} from 'node:path'
import {baseFiles, type CandidateSnapshot} from './competition-diff.ts'
import {checkedReceipt, verifyMergeCommit} from './merge-git.ts'
import {prepareProjectTests} from './project-test-source.ts'
import {resultSource, resultTarget, type ResultOptions} from './result-merge.ts'
import type {Scheduler} from './scheduler.ts'
import {inspectTestInventory} from './test-inventory.ts'

export type TestRequest = {id: string; slot: string; snapshotHash: string}
export type TestPlan<T = Record<string,string>> = {
  version: string
  extra: number
  prepare: (signal: AbortSignal) => Promise<T>
}
export type TestOptions = ResultOptions & {scheduler: Scheduler}
export class TestPlanBlocked extends Error {}
const stale = () => new TestPlanBlocked('方案或测试文件有变化，请重新打开任务，核对后再补测。')
const unsupported = () => new TestPlanBlocked('这类项目还不能自动补测。目前支持使用这套任务页面的 Python 项目。')
const required = ['dns_rule_engine/web_ui.html','dns_rule_engine/web.py','tests/__init__.py']

// 未确认前仅核对目录项、Git 文件名与文件属性。不能把展示用的截断列表当作完整清单。
async function localInputs(project: string, base: string) {
  const {status, samples, missingCount} = await inspectTestInventory(project, undefined, undefined, base)
  if (status !== 'missing') throw stale()
  if (samples.length !== missingCount || samples.some(p => !/^tests\/test_[a-zA-Z0-9_]+\.py$/.test(p))) {
    throw new TestPlanBlocked('有些漏掉的文件不能安全地带进补测。暂时只支持 tests 文件夹里最多 4 个常规 Python 测试文件。')
  }
  const files = await Promise.all(samples.map(async name => {
    const path = join(project, name)
    const info = await lstat(path, {bigint:true})
    if (!info.isFile() || info.nlink !== 1n || info.size > 1024n * 1024n || relative(path, await realpath(path))) throw stale()
    return [name, String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)]
  }))
  return {names:samples, files}
}

// Python 和网页脚本共用同一个版本核对流程。这里只认已保存的执行记录，页面不能提供路径或命令。
export function testSelection(options: TestOptions, {id, slot, snapshotHash}: TestRequest) {
  const task = options.store.tasks.get(id)
  if (!task || task.status !== 'ready' || options.isAutomating(id)) throw stale()
  const project = options.store.getProject(task.projectId)!.path
  const record = options.store.competitions.get(id)
  const candidate = record?.candidates.find(c => c.slot === slot)
  const pair = record ? undefined : options.getPair(id)
  if (pair ? slot !== 'A' : !candidate) throw stale()
  const execution = candidate?.executions.at(-1)
  const target = resultTarget(id, {taskId:id, mode:pair ? 'pair' : 'competition', snapshotHash,
    candidateId:pair?.id ?? candidate?.id, executionId:pair?.id ?? execution?.id})
  const source = resultSource(options, task, project, target, 'rollback')
  if (source.identity.choice !== slot) throw stale()
  async function withSnapshot<T>(signal: AbortSignal, load: (snapshot: CandidateSnapshot) => Promise<T>,
    {verifyAfter = false}: {verifyAfter?: boolean} = {}) {
    // 复查单版和独立函数验收共用目录锁，但不能切换整个任务的流程，否则页面重新获得焦点时会卸载选版区。
    const release = options.scheduler.acquire({taskId:id, runId:randomUUID(), kind:'result-check', slots:0,
      paths:[project, ...source.paths]})
    async function read() {
      signal.throwIfAborted()
      // 已经用到原项目的方案只读当时的提交，未采用的方案必须仍与本次执行的快照一致。
      const receipt = await checkedReceipt(project, source.identity)
      if (receipt && (receipt.status !== 'merged' || !receipt.mergeCommit)) throw stale()
      const current = resultSource(options, options.store.tasks.get(id)!, project, target, receipt ? 'rollback' : 'merge')
      if (JSON.stringify(source.identity) !== JSON.stringify(current.identity)) throw stale()
      const snapshot = await current.snapshot(receipt?.mergeCommit ?? undefined)
      if (receipt?.mergeCommit) await verifyMergeCommit(project, current.identity, receipt.mergeCommit, snapshot)
      signal.throwIfAborted()
      return snapshot
    }
    try {
      const result = await load(await read())
      // 分析期间用户也可能手动改动副本。需要直接显示结论时，返回前再比对一次。
      if (verifyAfter) await read()
      return result
    } finally { release() }
  }
  return {task,project,target,candidate,pairReport:pair?.rounds.at(-1)?.localReport,followUp:pair?.followUp,identity:source.identity,
    withSnapshot,changes:pair?.rounds.at(-1)?.files ?? execution?.files ?? []}
}

export function projectTestPlan(options: TestOptions) {
  return async (input: TestRequest): Promise<TestPlan> => {
    const {task,project,identity,withSnapshot} = testSelection(options,input)
    const files = await baseFiles(project, task.baseCommit, required)
    if (required.some(p => !files.has(p))) throw unsupported()
    const inputs = await localInputs(project, task.baseCommit)
    const fingerprint = (list: typeof inputs) => createHash('sha256')
      .update(JSON.stringify([project, identity, list.files])).digest('hex')
    const version = fingerprint(inputs)
    return {
      version, extra:inputs.names.length,
      prepare: signal => withSnapshot(signal, async snapshot => {
        const packet = await prepareProjectTests(project, snapshot, inputs.names, signal).catch(error => {
          // 组包函数将底层异常统一替换为安全的固定文案。
          if (error?.statusCode === 409) throw new TestPlanBlocked(error.message)
          throw stale()
        })
        if (fingerprint(await localInputs(project, task.baseCommit)) !== version) throw stale()
        return packet
      })
    }
  }
}
