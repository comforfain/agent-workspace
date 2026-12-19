import { runAcceptance, type CapturedRun } from './acceptance.ts'
import { noOutputMessage } from '../shared/recovery.ts'
import { captureSnapshot, collectCompetitionDiff, readTarget, type CandidateSnapshot } from './competition-diff.ts'
import type { CandidateExecution, Competition, Fusion } from './competition-store.ts'
import { needsOutputCheck, type AgentHandle, type AgentRegistry } from './agents.ts'
import type { Store } from './store.ts'
import type { Task } from './task-store.ts'
import { checkWebFusion } from './web-fusion-check.ts'
import type { WorktreePlan } from './worktrees.ts'
import type { FollowUp } from '../shared/follow-up.ts'
import { inspectWithHistory } from './repair-check.ts'
import { planLocalRepair } from './local-repair.ts'
import type { LocalReport } from '../shared/local-checks.ts'

export interface ExecutionOptions {
  store: Store
  dataDir: string
  desktopRoot: string
  agents: AgentRegistry
  onChange: () => void
  onError: (error: unknown) => void
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 3000)

export function executionCoordinator(options: ExecutionOptions) {
  const { store, onChange, desktopRoot } = options
  let closed = false
  const active = new Map<string, { record: Competition; stop: () => void; done: Promise<void> }>()

  function start(task: Task, project: string, record: Competition, prompt: string | ReadonlyMap<string, string>, release: () => void,
    outputHashes?: Map<string, string>, local?: {repair: boolean; baseline?:FollowUp}) {
    const fusion = record.fusion
    const checks = new Map<string, LocalReport>()
    const hashes = outputHashes ?? new Map<string,string>()
    const handles = new Set<AgentHandle>()
    const controller = new AbortController()
    let stopped = false
    const stop = () => {
      if (closed && fusion?.kind === 'web' && fusion.status === 'verifying') {
        controller.abort()
        return
      }
      if (stopped || (fusion && fusion.status !== 'running')) return
      stopped = true
      controller.abort()
      if (fusion) {
        fusion.status = 'cancelling'
        store.competitions.saveFusion(record.id, fusion)
      } else {
        record.status = 'cancelling'
        store.competitions.cancelling(record.id)
      }
      for (const handle of handles) handle.cancel()
      onChange()
    }
    async function runCandidate(lane: CandidateExecution, workspace: WorktreePlan) {
      const save = () => store.competitions.saveExecution(record.id, lane)
      let handle: AgentHandle | undefined
      let pendingCheck = false
      try {
        if (!lane.agentId) throw new Error('候选未绑定执行引擎。')
        const instruction = typeof prompt === 'string' ? prompt : prompt.get(lane.slot)
        if (!instruction) throw new Error('缺少对应方案的执行说明。')
        handle = options.agents.start({ agentId: lane.agentId, model: lane.model, reasoningEffort: lane.reasoningEffort }, {
          mode: 'write', cwd: workspace.path, prompt: instruction,
          onSessionId: id => { lane.nativeSessionId = id; save() },
          onEvent: event => {
            if (event.kind === 'assistant') { lane.summary = event.text.slice(0, 16000); save() }
          },
          onCommand: command => {
            lane.commands.push(command)
            if (lane.commands.length > 64) lane.commands.shift()
            save()
          },
          onUsage: usage => { lane.usage = usage; save() },
        })
        handles.add(handle)
        const result = await handle.done
        if (result.cancelled || stopped) lane.status = closed ? 'interrupted' : 'cancelled'
        else if (result.ok) lane.status = 'succeeded'
        else if (needsOutputCheck(lane.agentId, result)) {
          pendingCheck = true
          lane.exitTimedOut = true
        }
        else { lane.status = 'failed'; lane.error = result.error || '候选执行失败。' }
      } catch (error) {
        lane.status = 'failed'
        lane.error = errorText(error)
      } finally {
        if (handle) handles.delete(handle)
      }
      // 自动评审需要绑定各路刚结束时的内容，避免等待另一版期间引入额外改动。
      let output: CandidateSnapshot | undefined
      if (pendingCheck || ((outputHashes || local || fusion?.kind === 'web') && lane.status === 'succeeded')) {
        try {
          output = await captureSnapshot(project, workspace, task.baseCommit)
          if (!pendingCheck) hashes.set(lane.id, output.hash)
        } catch {
          if (pendingCheck || !local) {
            lane.status = 'failed'
            lane.error = pendingCheck ? 'Codex 收尾超时，无法完整读取这版改动，已停止后续操作。'
              : fusion ? '无法确认方案 C 的完整文件内容，已停止网页复验。' : '无法确认这一版的完整文件内容，已停止自动点评。'
          }
        }
      }
      try {
        // 失败或取消也可能有已写入的文件，一律从 Git 读取实际产物。
        lane.files = await collectCompetitionDiff(project, workspace, task.baseCommit)
        if (pendingCheck && output) {
          // 停树后的两个快照夹住差异采集。修复任务还必须区别于修复前版本。
          const [current, target] = await Promise.all([captureSnapshot(project, workspace, task.baseCommit), readTarget(project)])
          store.competitions.checkTarget(task.id, task.baseCommit, target)
          const prior = record.candidates.find(c => c.slot === lane.slot)?.executions.at(-2)
          if (current.hash !== output.hash || lane.files.length !== current.files.length ||
            lane.files.some((file, i) => file.path !== current.files[i].path || file.status !== current.files[i].status)) {
            lane.status = 'failed'
            lane.error = 'Codex 收尾超时，复核期间文件发生变化，已保留副本。'
          } else if (!output.files.length || (prior && (!hashes.has(prior.id) || hashes.get(prior.id) === output.hash))) {
            lane.status = 'failed'
            lane.error = noOutputMessage
          } else {
            lane.status = 'succeeded'
            hashes.set(lane.id, output.hash)
          }
        }
        if (!lane.files.length && lane.status === 'succeeded') {
          lane.status = 'failed'
          lane.error = '执行正常退出，但工作区没有相对于基准提交的文件改动。'
        }
      } catch (error) {
        lane.error = [lane.error, '文件差异采集失败：' + errorText(error)].filter(Boolean).join('\n')
        if (lane.status === 'succeeded' || pendingCheck) lane.status = 'failed'
      }
      if (!fusion) {
        if (local && output && lane.status === 'succeeded' && !stopped) {
          try {
            checks.set(lane.id, await inspectWithHistory(project, output, lane.slot, local.baseline, controller.signal))
          } catch (error) {
            if (!stopped) options.onError(error)
          }
        }
        if (stopped) lane.status = closed ? 'interrupted' : 'cancelled'
        lane.finishedAt = new Date().toISOString()
        save()
        onChange()
        return
      }
      return output
    }
    async function finishFusion(candidate: Fusion) {
      let capture: CapturedRun | CandidateSnapshot | undefined
      try {
        const output = await runCandidate(candidate, candidate)
        if (stopped || closed) candidate.status = closed ? 'interrupted' : 'cancelled'
        if (candidate.kind !== 'web' && candidate.status === 'succeeded'
          && !candidate.files.some(file => file.path === record.acceptance!.suite.modulePath && file.status !== 'deleted')) {
          candidate.status = 'failed'
          candidate.error = '工作区 C 未生成指定模块的改动，请检查实际文件。'
        }
        if (candidate.status === 'succeeded') {
          candidate.status = 'verifying'
          if (!store.competitions.saveFusion(record.id, candidate)) throw new Error('融合执行记录已变化，已停止复验。')
          onChange()
          if (candidate.kind === 'web') {
            if (!output) throw new Error('无法读取方案 C 的网页快照。')
            const report = await checkWebFusion(task, project, options.dataDir, desktopRoot, record, candidate, output, controller.signal)
            controller.signal.throwIfAborted()
            Object.assign(candidate, report)
            candidate.status = report.error ? 'failed' : 'succeeded'
            capture = output
          } else {
            // 用原始套件重新读取三个工作区，避免把之前的 A/B 结果当作当前结果。
            capture = await runAcceptance(task, project, options.dataDir, record.acceptance!.suite, record.candidates, desktopRoot)
            candidate.status = 'succeeded'
          }
        }
      } catch (error) {
        candidate.status = controller.signal.aborted ? 'interrupted' : 'failed'
        candidate.error = controller.signal.aborted ? '工作台已关闭，网页复验中断。' : errorText(error)
      }
      candidate.finishedAt = new Date().toISOString()
      try {
        if (!store.competitions.saveFusion(record.id, candidate, capture)) throw new Error('融合记录已变化，保存失败。')
      } catch (error) {
        if (candidate.kind !== 'web' || !capture) throw error
        // 快照和检查报告在同一事务中。若校验失败，单独记录失败原因，避免永远显示复验中。
        delete candidate.version
        delete candidate.checks
        candidate.status = 'failed'
        candidate.error = '无法保存与本次执行一致的网页快照和复验结果。'
        if (!store.competitions.saveFusion(record.id, candidate)) throw error
        options.onError(error)
      }
    }
    // 即使某一路落盘失败，也要等另一路退出才释放工作区和两个执行名额。
    // 修复时仅运行本次新增的执行，不唤醒已经完成的另一版。
    async function batch(repair: boolean): Promise<void> {
        const inputs = record.candidates.filter(c => c.kind === 'implementation' && c.executions.at(-1)?.status === 'running')
        const results = await Promise.allSettled(inputs.map(c => runCandidate(c.executions.at(-1)!, c)))
        for (const [index, result] of results.entries()) {
          if (result.status !== 'rejected') continue
          const lane = inputs[index].executions.at(-1)!
          lane.status = 'failed'
          lane.error = '保存执行结果失败：' + errorText(result.reason)
          lane.finishedAt = new Date().toISOString()
          store.competitions.saveExecution(record.id, lane)
        }
        let plan: Awaited<ReturnType<typeof planLocalRepair>>
        if (repair && !stopped && !closed) {
          try { plan = await planLocalRepair(options, task, project, record, checks, controller.signal) }
          catch (error) { if (!stopped) options.onError(error) }
        }
        // 结束首轮和登记修复之间不让出事件循环，客户端不会在此时收到已完成通知。
        store.competitions.finish(record)
        if (plan && !stopped && !closed) {
          Object.assign(record, store.competitions.beginRepair(record, plan.originals, true))
          prompt = plan.prompts
          onChange()
          await batch(false)
        }
    }
    const implement = fusion ? finishFusion(fusion) : batch(local?.repair === true)
    const done = implement.finally(() => { active.delete(task.id); release(); onChange() })
    // 应用存储异常也要释放执行占位。未能落盘的执行会在重启时按中断恢复。
    void done.catch(options.onError)
    active.set(task.id, { record, stop, done })
    return done
  }

  return {
    start,
    get closed() { return closed },
    get: (taskId: string) => active.get(taskId),
    async close() {
      closed = true
      const jobs = [...active.values()]
      for (const job of jobs) job.stop()
      await Promise.allSettled(jobs.map(job => job.done))
    },
  }
}
