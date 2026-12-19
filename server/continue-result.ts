import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { ProjectTrialTarget } from '../shared/project-trial.ts'
import { readTarget } from './competition-diff.ts'
import { appliedLink } from './applied-repair.ts'
import { httpError } from './http-input.ts'
import { mergeReceipt } from './merge-git.ts'
import { checkPreviewText } from './preview-materials.ts'
import { repairRequests } from './repair-requests.ts'
import { resultFields, resultSource, resultTarget, type ResultOptions } from './result-merge.ts'
import type { Scheduler } from './scheduler.ts'
import { validateSeed } from './seed-pair.ts'
import type { Task } from './task-store.ts'
import { inspectBase } from './worktrees.ts'

const conflict = () => httpError(409, '原项目或选中的版本变了。请回到原任务，重新看看要用哪一版。')
const file = (root: string, id: string) => join(root, 'continue-' + id + '.json')
type Link = {id: string; target: ProjectTrialTarget; choice: string; evidence: string}

// 只记来源与校验信息，不另存代码。读取任务时展示来源，启动前在调度锁内再核对实际文件。
export function continuation(root: string, id: string): Link | undefined {
  if (!/^[a-f0-9-]{36}$/.test(id)) return
  const name = file(root, id)
  const stat = lstatSync(name, {throwIfNoEntry: false})
  if (!stat) return
  try {
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2048) throw conflict()
    const link = JSON.parse(readFileSync(name, 'utf8')) as Link
    if (link.id !== id || !/^[ABC]$/.test(link.choice) || !/^[a-f0-9]{64}$/.test(link.evidence)) throw conflict()
    return {...link, target: resultTarget(link.target.taskId, link.target)}
  } catch { throw httpError(409, '找不到这次修改的来源，请从原任务重新点「接着改」。') }
}

function resolveSource(options: ResultOptions, task: Task, target: ProjectTrialTarget) {
  const project = options.store.getProject(task.projectId)!.path
  const source = resultSource(options, task, project, target, 'merge')
  return {...source, project, target, baseline:appliedLink(options.dataDir, task)?.repair.baseline, async read() {
    if (await mergeReceipt(project, task.id)) throw conflict()
    const actual = await readTarget(project)
    if (actual.branch !== source.identity.branch || actual.head !== task.baseCommit ||
        await inspectBase(project) !== task.baseCommit) throw conflict()
    const snapshot = await source.snapshot()
    validateSeed(snapshot)
    return snapshot
  }}
}

export function resolveContinuation(options: ResultOptions, task: Task, hash: unknown) {
  const link = continuation(options.dataDir, task.id)
  if (!link && hash === undefined) return
  if (!link || link.target.snapshotHash !== hash) throw conflict()
  const original = options.store.tasks.get(link.target.taskId)
  if (!original || original.projectId !== task.projectId || original.id === task.id ||
      original.baseCommit !== task.baseCommit) throw conflict()
  const source = resolveSource(options, original, link.target)
  if (source.identity.choice !== link.choice || source.identity.resultEvidence !== link.evidence ||
      options.store.competitions.target(task.id)?.branch !== source.identity.branch) throw conflict()
  return source
}

export function registerContinuation(app: FastifyInstance, options: ResultOptions & {scheduler: Scheduler; onChange: () => void}) {
  const {store, scheduler, dataDir, desktopRoot} = options
  const submit = repairRequests('continue', options, task => continuation(dataDir, task.id))
  app.post<{Params: {id: string}}>('/api/tasks/:id/continue', async (request, reply) => {
    const target = resultTarget(request.params.id, request.body)
    const body = request.body as Record<string, unknown>
    if (body.confirm !== true || Object.keys(request.query as object).length ||
        Object.keys(body).some(k => ![...resultFields, 'feedback', 'confirm', 'requestId'].includes(k)) ||
        typeof body.feedback !== 'string' || !body.feedback.trim() || body.feedback.length > 2000) {
      throw httpError(400, '请用 1 到 2000 个字说说还想改哪里，再确认新建任务。')
    }
    const original = store.tasks.get(target.taskId)
    if (!original) throw httpError(404, '找不到原任务。')
    const feedback = body.feedback.trim()
    return submit(reply, original.projectId, body.requestId, {target, feedback}, async save => {
      const source = resolveSource(options, original, target)
      const {choice, branch, resultEvidence} = source.identity
      const note = original.handoffs.filter(h => h.target === 'both').at(-1)
      const goal = [original.goal, note?.text, '在上一版的基础上接着改，保留其他功能。这次的要求是\n' + feedback]
        .filter(Boolean).join('\n\n')
      if (goal.length > 12000) throw httpError(400, '加上之前的要求后超过了 12000 字，请缩短这次的说明。')
      checkPreviewText(goal, [dataDir, desktopRoot, source.project, ...source.paths])
      const id = randomUUID()
      const release = scheduler.acquire({taskId: original.id, runId: id, kind: 'preview', slots: 0, paths: [source.project, ...source.paths]})
      try {
        await source.read()
        const link = {id, target, choice, evidence: resultEvidence}
        // 先独占写入引用，再创建待确认任务。失败时不会把它当作从零开始的普通任务。
        writeFileSync(file(dataDir, id), JSON.stringify(link), {flag: 'wx', mode: 0o600, flush: true})
        const title = '接着改 · ' + feedback.replace(/\s+/g, ' ').slice(0, 60)
        return save({id, title, goal, acceptance:original.acceptance, baseCommit:original.baseCommit, branch, link})
      } finally { release() }
    })
  })
}
