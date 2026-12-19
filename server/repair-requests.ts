import {createHash} from 'node:crypto'
import type {FastifyReply} from 'fastify'
import type {ProjectTrialTarget} from '../shared/project-trial.ts'
import {httpError} from './http-input.ts'
import type {Store} from './store.ts'
import {taskKey} from './task-key.ts'
import type {Task} from './task-store.ts'

type Input = {target:ProjectTrialTarget; feedback:string; title?:string; mergeCommit?:string}
type SavedFields = Pick<Task,'id'|'title'|'goal'|'acceptance'|'baseCommit'>
type Draft = SavedFields & {branch:string; link:object}
type Create = (save:(draft:Draft)=>string) => Promise<string>
type Options = {store:Store; onChange:()=>void}
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const different = () => httpError(409,'这次提交已用于其他内容，请回到原任务核对。')
const incomplete = () => httpError(409,'已受理这次提交，但无法核对已保存的任务来源。请保留任务记录，检查工作台数据目录。')

export function repairRequests(kind:'continue'|'repair-applied', {store,onChange}:Options, readLink:(task:Task)=>object|undefined) {
  const pending = new Map<string,{inputHash:string; work:Promise<string>}>()
  return async (reply:FastifyReply, projectId:string, requestId:unknown, input:Input, create:Create) => {
    const key = taskKey(kind,projectId,requestId)
    const inputHash = digest([input.target,input.feedback.trim(),input.title?.trim(),input.mergeCommit])
    // 状态、分工和交接可在创建后变化。核对请求和任务创建时固定的内容及来源。
    const sourceHash = (task:SavedFields, branch:string, link:object) =>
      digest([key,inputHash,task.id,task.title.trim(),task.goal.trim(),task.acceptance.trim(),task.baseCommit,branch,link])
    const saved = store.tasks.request(key)
    if (saved) {
      if (saved.inputHash !== inputHash) throw different()
      // 已创建的任务即使原项目后来有了新提交也能找回。启动时仍会核对当前项目和副本。
      const task = store.tasks.get(saved.taskId)
      const target = store.competitions.target(saved.taskId)
      if (!task || task.projectId !== projectId || task.id === input.target.taskId ||
          !target || target.head !== task.baseCommit) throw incomplete()
      const link = readLink(task)
      if (!link || sourceHash(task,target.branch,link) !== saved.sourceHash) throw incomplete()
      return reply.code(200).send({id:task.id,requestId})
    }

    // 同号并发共用一次检查和一次创建，避免第二个请求撞上第一个持有的工作区锁。
    const active = pending.get(key)
    if (active) {
      if (active.inputHash !== inputHash) throw different()
      return reply.code(200).send({id:await active.work,requestId})
    }
    const work = create(draft => {
      const {id,title,goal,acceptance,baseCommit,branch,link} = draft
      store.tasks.create(projectId,title,goal,acceptance,baseCommit,branch,id,
        {key,inputHash,sourceHash:sourceHash(draft,branch,link)})
      onChange()
      return id
    })
    pending.set(key,{inputHash,work})
    try {
      const id = await work
      return reply.code(201).send({id,requestId})
    } finally { pending.delete(key) }
  }
}
