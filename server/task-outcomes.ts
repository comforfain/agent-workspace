import type {TaskOutcome} from '../shared/task-outcome.ts'
import type {Project, Store} from './store.ts'
import type {Task} from './task-store.ts'
import {checkedReceipt, localGit} from './merge-git.ts'
import {mergeIdentity} from './merge-routes.ts'
import {resultStatus, type ResultOptions} from './result-merge.ts'

type Round = ReturnType<Store['listRoundSummaries']>[number]

function roundOutcome(store: Store, round: Round): TaskOutcome {
  if (round.webVersion) {
    // 推荐用于生成优化版时也会留下记录，不能当作用户已经采纳。
    const versions = store.webVersions.get(round.roundId, round.webVersion)
    if (versions.adopted) return 'web_adopted'
    if (versions.proposed) return 'web_proposed'
    return 'unavailable'
  }
  if (round.choice === 'defer') return 'deferred'
  if (round.choice) return 'reviewed'
  if (round.status === 'cancelled') return 'cancelled'
  if (round.status === 'partial') return 'partial'
  if (round.status !== 'succeeded') return 'failed'
  return round.fusionStatus && round.fusionStatus !== 'succeeded' ? 'partial' : 'options'
}

async function recordedOutcome(options: ResultOptions, project: string, task: Task): Promise<TaskOutcome> {
  // 独立审查通过的方案和直接采用的副本用不同凭据。沿用详情页的核对规则，不凭引用名称推断成功。
  const record = options.store.competitions.get(task.id)
  const receipt = record?.review?.snapshotHash
    ? await checkedReceipt(project, mergeIdentity(record))
    : (await resultStatus(options, task, project)).receipt
  return receipt?.status ?? 'unavailable'
}

export type ListOutcomes = (project: Project, tasks: Task[]) => Promise<Map<string, TaskOutcome>>

export function taskOutcomesFor(options: ResultOptions): ListOutcomes {
  return async (project, tasks) => {
    const outcomes = new Map<string, TaskOutcome>()
    if (!tasks.length) return outcomes
    for (const row of options.store.listRoundSummaries(project.id)) {
      try { outcomes.set(row.taskId, roundOutcome(options.store, row)) }
      catch { outcomes.set(row.taskId, 'unavailable') }
    }
    // 按项目一次找出有写入记录的任务，只有命中才读提交。不会检出文件、运行项目或访问远程仓库。
    let ids: Set<string>
    try {
      const prefix = 'refs/agent-workspace/'
      const lines = await localGit(project.path, ['for-each-ref', '--format=%(refname)', prefix])
      ids = new Set(lines.split('\n').map(ref => ref.slice(prefix.length).split('/')[0]))
    } catch {
      for (const task of tasks) outcomes.set(task.id, 'unavailable')
      return outcomes
    }
    const pending = tasks.filter(task => ids.has(task.id)).values()
    async function verify() {
      for (const task of pending) {
        try { outcomes.set(task.id, await recordedOutcome(options, project.path, task)) }
        catch { outcomes.set(task.id, 'unavailable') }
      }
    }
    await Promise.all([verify(), verify()])
    return outcomes
  }
}
