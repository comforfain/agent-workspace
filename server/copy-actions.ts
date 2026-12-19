import {createHash,randomUUID} from 'node:crypto'
import type {CopyVersions} from '../shared/project-copies.ts'
import {captureSnapshot,type CandidateSnapshot} from './competition-diff.ts'
import {copyArchiveZip,listCopyArchives,loadCopyArchive,saveCopyArchive,validateCopyArchive} from './copy-archive.ts'
import {historicalCopy} from './copy-history.ts'
import {inspectCopy,trustedPlan} from './copy-inspection.ts'
import {checkRebuild,rebuildCopy} from './copy-rebuild.ts'
import {httpError} from './http-input.ts'
import {selectedCopy,type Copy} from './project-copies.ts'
import type {Scheduler} from './scheduler.ts'
import {replayFreshCopy,validateReplay} from './seed-pair.ts'
import type {Store,Project} from './store.ts'
import {git} from './worktrees.ts'

type Options = {
  store:Store; scheduler:Scheduler; dataDir:string; desktopRoot?:string
  active:(taskId:string)=>boolean; stateChanged:()=>void
}
export const copyActions = {versions:3,archive:5,download:5,preview:5,restore:6} as const
type Action = keyof typeof copyActions
const conflict = (message:string)=>httpError(409,message)
const stale = ()=>conflict('这份副本或所选版本已变化，请重新检查后再确认。')

// 归档随任务和副本身份保留。会话绑定和项目位置会变化，不参与持久化的归档编号。
export function archiveBinding(project:Project,copy:Copy) {
  return createHash('sha256').update(JSON.stringify([
    project.id,copy.taskId,copy.id,copy.slot,copy.branch,copy.baseCommit,
  ])).digest('hex')
}

function describe(snapshot:CandidateSnapshot) {
  return {
    hash:snapshot.hash,bytes:snapshot.files.reduce((n,file)=>n+(file.content?.length ?? 0),0),
    files:snapshot.files.map(({path,status})=>({path,status})),
  }
}

async function capture(project:Project,copy:Copy) {
  // 暂存区可能含有另一个版本。磁盘快照无法同时表示两版，避免让用户以为都已保存。
  const staged = () => git(copy.path,['diff','--cached','--no-ext-diff','--no-textconv','--name-only','-z','HEAD','--'])
  if (await staged()) throw conflict('副本中有暂存的改动。请先在 Git 中核对暂存区，工作台不会代你修改。')
  const snapshot = await captureSnapshot(project.path,copy,copy.baseCommit)
  if (await staged()) throw stale()
  if (!snapshot.files.length) throw conflict('没有可归档的文件改动。被 Git 忽略的内容和空目录不在归档范围内。')
  validateCopyArchive(snapshot)
  return snapshot
}

export async function copyAction(action:Action,project:Project,body:unknown,options:Options,signal:AbortSignal) {
  const {store,scheduler,dataDir} = options
  const copy = selectedCopy(store,project,body)
  const {taskId,baseCommit} = copy
  const binding = archiveBinding(project,copy)
  const {hash,source,confirm} = body as {hash?:unknown;source?:unknown;confirm?:unknown}
  if ((action === 'archive' || action === 'restore') && confirm !== true) throw httpError(400,'请先确认本次操作。')
  if (action !== 'versions' && (typeof hash !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash))) {
    throw httpError(400,'请选择完整的版本。')
  }
  if (store.tasks.get(taskId)?.status !== 'ready' || !trustedPlan(project.path,copy,options)) throw stale()
  function recheck() {
    signal.throwIfAborted()
    selectedCopy(store,project,body)
    if (store.hasRunningSession(project.id) || options.active(taskId)) throw conflict('项目使用中，请稍后重试。')
  }
  recheck()
  if (scheduler.has(taskId) || scheduler.has(project.id)) throw conflict('工作区使用中，请稍后重试。')
  const release = scheduler.acquire({taskId,runId:randomUUID(),kind:'prepare',slots:0,paths:[project.path,copy.path]})
  try {
    if (action === 'versions') {
      const check = await inspectCopy(project.path,copy,options,signal)
      const result:CopyVersions = {baseCommit,versions:[],missing:check.state === 'missing'}
      let history:Awaited<ReturnType<typeof historicalCopy>>
      try {
        const archives = await listCopyArchives(dataDir,binding)
        result.versions = archives.map(info=>({...info,source:'archive',label:'本机归档'}))
      } catch {
        result.warning = '本机归档无法完整读取，请保留归档目录并检查磁盘。'
      }
      try {
        history = await historicalCopy(store,dataDir,copy)
        if (history?.snapshot.files.length) {
          validateCopyArchive(history.snapshot)
          if (history.snapshot.baseCommit !== baseCommit) throw stale()
        }
      } catch {
        history = undefined
        result.warning = (result.warning ?? '')+'任务历史中的改动未能通过完整性或安全检查，已排除该版本。'
      }
      try {
        if (check.state === 'missing') await checkRebuild(project.path,copy,options)
        else if (check.state === 'modified') result.draft = describe(await capture(project,copy))
        else if (check.state === 'clean') result.blocked = '副本没有额外改动，无需新建归档。'
        else result.blocked = '副本位置、登记或文件状态无法核实。请先检查磁盘和 Git 状态。'
      } catch (reason) {
        if (!(reason instanceof Error && 'statusCode' in reason)) throw reason
        result.blocked = reason.message
      }
      // 与当前文件或历史快照同版时，必须先验证归档里的字节，不能用损坏的归档遮住可用版本。
      for (const version of result.versions) {
        if (version.hash !== result.draft?.hash && version.hash !== history?.snapshot.hash) continue
        try {await loadCopyArchive(dataDir,binding,version.hash)}
        catch {
          result.versions = result.versions.filter(item=>item !== version)
          result.warning = (result.warning ?? '')+'本机有归档未通过校验，请保留现有文件。'
          if (version.hash === result.draft?.hash) {
            result.draft = undefined
            result.blocked = '同一版本的归档损坏，无法直接覆盖。请先另行备份副本。'
          }
        }
      }
      if (history?.snapshot.files.length && !result.versions.some(item=>item.hash === history.snapshot.hash)) {
        const {hash,files,bytes} = describe(history.snapshot)
        result.versions.push({source:'history',label:history.source,hash,files:files.length,bytes})
      }
      recheck()
      return result
    }
    if (action === 'archive') {
      if ((await inspectCopy(project.path,copy,options,signal)).state !== 'modified') throw stale()
      const snapshot = await capture(project,copy)
      if (snapshot.hash !== hash) throw stale()
      recheck()
      return await saveCopyArchive(dataDir,binding,snapshot)
    }
    let snapshot:CandidateSnapshot|undefined
    if (source === 'base') {
      if (action !== 'restore' || hash !== baseCommit) throw stale()
    } else {
      if (source === 'archive') snapshot = await loadCopyArchive(dataDir,binding,String(hash))
      else if (source === 'history') snapshot = (await historicalCopy(store,dataDir,copy))?.snapshot
      else throw httpError(400,'请选择要核对的归档或任务记录。')
      if (!snapshot || snapshot.hash !== hash || snapshot.baseCommit !== baseCommit) throw stale()
      if (action === 'download') return copyArchiveZip(snapshot)
      validateCopyArchive(snapshot)
      await validateReplay(project.path,snapshot)
      if (action === 'preview') return describe(snapshot)
    }
    if (action !== 'restore') throw httpError(400,'请重新选择操作。')
    recheck()
    // 创建前服务端再次校验缺失状态和原分支。创建开始后，即使浏览器断开也要完成复核。
    await rebuildCopy(project.path,copy,options)
    try {
      if (snapshot) {
        selectedCopy(store,project,body)
        await replayFreshCopy(project.path,copy,snapshot)
      }
    } catch {
      throw conflict('初始副本已重建，但归档改动未能完整恢复。请保留副本和归档，下载后核对文件。')
    } finally {options.stateChanged()}
    return {ok:true,restored:snapshot?.files.length ?? 0}
  } finally {release()}
}
