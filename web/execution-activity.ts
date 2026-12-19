import type {CandidateExecution} from '../server/competition-store.ts'
import {commandActivity,recentActivity} from '../shared/execution-activity.ts'

function recordedCommands({commands,recoveredFrom}:CandidateExecution) {
  // 只保留最近 64 条已结束的操作。退出码无法说明整个任务或测试是否通过。
  if (recoveredFrom || !Array.isArray(commands) || !commands.length || commands.length > 64) return
  for (const item of commands) {
    if (typeof item?.command !== 'string' || !item.command.trim() || !Number.isSafeInteger(item.exitCode)) return
  }
  return commands
}

export function executionActivity(execution:CandidateExecution):string | undefined {
  if (execution.status !== 'running' || execution.finishedAt !== null) return
  const commands = recordedCommands(execution)
  if (!commands) return
  return recentActivity(commandActivity(commands.at(-1)!.command),commands.length,commands.length === 64)
}

export function executionTrail(execution:CandidateExecution):string[] {
  const commands = recordedCommands(execution)
  if (!commands) return []
  const other = '其他操作'
  const trail:string[] = []
  // 从最新一条倒着取三段，未知操作也占一段，避免把它两侧的相同动作合并。
  for (let i = commands.length - 1; i >= 0 && trail.length < 3; i--) {
    const action = commandActivity(commands[i].command) ?? other
    if (action !== trail[0]) trail.unshift(action)
  }
  return trail.some(action => action !== other) ? trail : []
}
