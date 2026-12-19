import {createHash, randomUUID} from 'node:crypto'
import {lstatSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {FastifyInstance} from 'fastify'
import {matchesSource, type AppliedRepair} from '../shared/follow-up.ts'
import type {ProjectTrialTarget} from '../shared/project-trial.ts'
import {readTarget} from './competition-diff.ts'
import {collectFollowUp} from './follow-up.ts'
import {httpError} from './http-input.ts'
import {inspectKnown} from './local-checks.ts'
import {checkedReceipt, localGit, verifyMergeCommit} from './merge-git.ts'
import {checkPreviewText} from './preview-materials.ts'
import {repairRequests} from './repair-requests.ts'
import type {TestOptions} from './project-test-plan.ts'
import {resultFields, resultSource, resultTarget, type ResultOptions} from './result-merge.ts'
import type {Task} from './task-store.ts'
import {inspectBase} from './worktrees.ts'

type Link = {
  nonce:string; projectId:string; baseCommit:string; branch:string; mergeCommit:string
  target:ProjectTrialTarget; repair:AppliedRepair
}
const conflict = () => httpError(409,'原项目的版本或采用记录变了。请回到原任务，重新点「准备修复」。')
const file = (dir:string,id:string) => join(dir,'applied-repair-' + id + '.json')
const limit = 512 * 1024
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const fields = [...resultFields,'title','feedback','mergeCommit','confirm','requestId']

// 自动协作和修复任务都用 UUIDv8。automatic.ts 的 taskKey 第四段以 a 开头，
// 修复任务以 8 开头。只跳过已知的自动任务格式，修复记录丢失时仍要拦截。
const automaticId = /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-a[a-f0-9]{3}-[a-f0-9]{12}$/
function repairId(text:string) {
  const h = createHash('sha256').update(text).digest('hex')
  return [h.slice(0,8),h.slice(8,12),'8'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-')
}

export function appliedLink(dir:string, task:Task):Link | undefined {
  if (task.id[14] !== '8' || automaticId.test(task.id)) return
  try {
    if (!/^[a-f0-9-]{36}$/.test(task.id)) throw conflict()
    const name = file(dir,task.id)
    const stat = lstatSync(name)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw conflict()
    const text = readFileSync(name,'utf8')
    if (repairId(text) !== task.id) throw conflict()
    const link = JSON.parse(text) as Link
    const {repair,target} = link
    if (link.projectId !== task.projectId || link.baseCommit !== task.baseCommit || !commit.test(link.mergeCommit) ||
        repair.applied !== true || repair.sourceTaskId === task.id || repair.snapshotHash !== target.snapshotHash ||
        !matchesSource(repair.baseline,repair)) throw conflict()
    return {...link,target:resultTarget(repair.sourceTaskId,target)}
  } catch {
    throw httpError(409,'找不到完整的修复记录。请回到原任务，重新点「准备修复」。')
  }
}

// 只读取已经采用的提交，不依赖当时的副本，更不会把旧文件重新铺到当前项目上。
async function adopted(project:string, source:ReturnType<typeof resultSource>, mergeCommit:string) {
  const receipt = await checkedReceipt(project,source.identity)
  if (receipt?.status !== 'merged' || receipt.mergeCommit !== mergeCommit) throw conflict()
  const snapshot = await source.snapshot(mergeCommit)
  await verifyMergeCommit(project,source.identity,mergeCommit,snapshot)
  return snapshot
}

async function currentBase(project:string,branch:string,mergeCommit:string) {
  const target = await readTarget(project)
  if (target.branch !== branch) throw conflict()
  const base = await inspectBase(project,'原项目还有改动没提交。请先在 Git 里提交这些改动，再回来新建修复任务。你的文件没有被改动。')
  if (target.head !== base) throw conflict()
  if (target.head !== mergeCommit &&
      await localGit(project,['merge-base',mergeCommit,target.head]).catch(() => '') !== mergeCommit) throw conflict()
  return target.head
}

export async function verifyAppliedStart(options:ResultOptions, task:Task, project:string, link:Link) {
  const original = options.store.tasks.get(link.target.taskId)
  if (original?.projectId !== task.projectId || options.store.competitions.target(task.id)?.branch !== link.branch) throw conflict()
  const source = resultSource(options,original,project,link.target,'rollback')
  if (source.identity.branch !== link.branch || source.identity.choice !== link.repair.choice) throw conflict()
  await adopted(project,source,link.mergeCommit)
  if (await currentBase(project,link.branch,link.mergeCommit) !== task.baseCommit) throw conflict()
}

export function registerAppliedRepair(app:FastifyInstance, options:TestOptions & {onChange:()=>void}) {
  const {store,scheduler,dataDir,desktopRoot} = options
  const submit = repairRequests('repair-applied',options,task=>appliedLink(dataDir,task))
  const shutdown = new AbortController()
  app.addHook('preClose',async () => {shutdown.abort()})
  app.post<{Params:{id:string}}>('/api/tasks/:id/repair-applied',async (request,reply) => {
    const target = resultTarget(request.params.id,request.body)
    const body = request.body as Record<string,unknown>
    const {title,feedback,mergeCommit} = body
    if (body.confirm !== true || Object.keys(request.query as object).length || Object.keys(body).some(k => !fields.includes(k)) ||
        typeof title !== 'string' || !title.trim() || title.length > 160 || typeof mergeCommit !== 'string' ||
        !commit.test(mergeCommit) || typeof feedback !== 'string' || !feedback.trim() || feedback.length > 2000) {
      throw httpError(400,'请核对采用的版本，用 1 到 2000 个字说明要修哪里，再确认创建修复任务。')
    }
    const original = store.tasks.get(target.taskId)
    if (!original) throw httpError(404,'找不到原任务。')
    return submit(reply,original.projectId,body.requestId,{target,feedback,title,mergeCommit},async save=>{
      const project = store.getProject(original.projectId)!.path
      const source = resultSource(options,original,project,target,'rollback')
      const {choice,branch} = source.identity
      checkPreviewText(feedback,[dataDir,desktopRoot,project,...source.paths])
      const nonce = randomUUID()
      const release = scheduler.acquire({taskId:original.id,runId:nonce,kind:'preview',slots:0,paths:[project,...source.paths]})
      const client = new AbortController()
      const stop = () => client.abort()
      const signal = AbortSignal.any([client.signal,shutdown.signal])
      reply.raw.once('close',stop)
      try {
        const snapshot = await adopted(project,source,mergeCommit)
        const baseCommit = await currentBase(project,branch,mergeCommit)
        const prior = appliedLink(dataDir,original)?.repair.baseline
        const baseline = await collectFollowUp(options,{...source,project,target,baseline:prior},snapshot,signal)
        const checks = await inspectKnown(project,baseCommit,baseline.issues,signal)
        baseline.before = checks.map(item => item.status)
        const repair:AppliedRepair = {applied:true,sourceTaskId:original.id,choice,snapshotHash:target.snapshotHash,baseline}
        const link:Link = {nonce,projectId:original.projectId,baseCommit,branch,mergeCommit,target,repair}
        const text = JSON.stringify(link)
        if (Buffer.byteLength(text) > limit || !matchesSource(baseline,repair)) throw conflict()
        const id = repairId(text)
        if (await currentBase(project,branch,mergeCommit) !== baseCommit) throw conflict()
        signal.throwIfAborted()
        writeFileSync(file(dataDir,id),text,{flag:'wx',mode:0o600,flush:true})
        return save({id,title,goal:feedback,baseCommit,branch,link,
          acceptance:'复查列出的问题，确认原有功能仍能使用。列出通过、未通过和没测到的部分。'})
      } finally {
        reply.raw.off('close',stop)
        release()
      }
    })
  })
}
