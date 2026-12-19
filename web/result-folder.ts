import type {CopyInventory, CopyResult} from '../shared/project-copies.ts'
import {api} from './api.ts'

export type ResultFolder = {
  project:{id:string; path:string}
  copy?:{taskId:string; slot:string; path:string; branch:string}
}

const projectChanged = '项目位置可能已变化，请在「本地项目」的「管理」里重新核对。'
const copyChanged = '副本登记与当前任务对不上，请在「管理」的「任务副本」里核对位置和分支。'
const unconfirmed = '没能确认文件夹是否已打开，请先查看文件资源管理器，再决定是否重试。'

// 同一任务可能有多个方案和多轮网页优化。只认本次任务显示的完整位置，不猜相似目录。
function copyKey(inventory:CopyInventory, projectPath:string, copy:NonNullable<ResultFolder['copy']>) {
  if (inventory?.path !== projectPath) throw new Error(projectChanged)
  const groups = Array.isArray(inventory.groups) ? inventory.groups.filter(group=>group?.id === copy.taskId) : []
  if (groups.length !== 1 || !Array.isArray(groups[0].copies)) throw new Error(copyChanged)
  const entries = groups[0].copies
  const matches = entries.filter(entry=>entry?.slot === copy.slot && entry.path === copy.path &&
    entry.branch === copy.branch && entry.iteration === null)
  const key = matches[0]?.key
  if (matches.length !== 1 || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) ||
      entries.some(entry=>entry !== matches[0] && entry?.key === key)) throw new Error(copyChanged)
  return key
}

function failure(reason:unknown, signal:AbortSignal) {
  const cause = signal.aborted ? signal.reason : reason
  if (cause instanceof Error && cause.name === 'TimeoutError') {
    return new Error('打开文件夹超时，请先查看文件资源管理器，未打开时再检查磁盘连接。')
  }
  if (signal.aborted) return signal.reason
  if (cause instanceof TypeError) return new Error('工作台连接中断，请先查看文件资源管理器，恢复连接后再重试。')
  if (cause instanceof Error && 'status' in cause) {
    if (cause.status === 403) return new Error('请在本机工作台打开任务，再试一次。')
    if (cause.status === 404) return new Error('找不到这个项目，请刷新项目列表后重新打开任务。')
    if (cause.status === 409) {
      if (cause.message.includes('正在检查')) return new Error('工作台正在检查这个项目，请等检查结束后重试。')
      if (cause.message.includes('暂时无法访问')) return new Error('暂时无法访问文件夹，请检查磁盘连接和访问权限后重试。')
      if (cause.message.includes('文件资源管理器') || cause.message.includes('无法直接打开')) {
        return new Error('无法直接打开文件夹，请复制路径，粘贴到文件资源管理器的地址栏。')
      }
      if (cause.message.includes('副本')) return new Error(copyChanged)
      return new Error(projectChanged)
    }
  }
  return new Error(unconfirmed)
}

export async function openResultFolder({project,copy}:ResultFolder, signal:AbortSignal, send=api):Promise<void> {
  if (!project?.id?.trim() || !project.path?.trim()) throw new Error(projectChanged)
  const {id,path} = project
  const base = '/projects/'+encodeURIComponent(id)
  async function request<T>(url:string, body?:object) {
    let cancel:(()=>void)|undefined
    try {
      signal.throwIfAborted()
      // 底层请求尚未响应取消时，也要立即结束等待，避免迟到的清单触发下一步。
      const cancelled = new Promise<never>((_,reject)=>{
        cancel = ()=>reject(signal.reason)
        signal.addEventListener('abort',cancel,{once:true})
      })
      const value = await Promise.race([send<T>(base+url,body,signal),cancelled])
      signal.throwIfAborted()
      return value
    } catch (reason) {
      throw failure(reason,signal)
    } finally {
      if (cancel) signal.removeEventListener('abort',cancel)
    }
  }
  let result:CopyResult|{ok:true}
  if (copy === undefined) {
    result = await request('/open-folder',{path})
  } else {
    if (!copy?.taskId?.trim() || !['A','B','C'].includes(copy.slot) || !copy.path?.trim() || !copy.branch?.trim()) {
      throw new Error(copyChanged)
    }
    // 服务端会复查登记和 Git 工作树。只传项目路径与清单编号，不接受任意副本路径。
    const expected = {...copy}
    const inventory = await request<CopyInventory>('/copies')
    const key = copyKey(inventory,path,expected)
    result = await request('/copies/open-folder',{path,taskId:expected.taskId,key})
  }
  if (!result || typeof result !== 'object') throw new Error(unconfirmed)
  if ('state' in result) {
    switch (result.state) {
      case 'busy': throw new Error('任务或会话正在使用这个项目，请等它结束后再试。')
      case 'missing': throw new Error('找不到这份副本，请在「管理」的「任务副本」里核对位置和可恢复的版本。')
      case 'invalid': throw new Error(copyChanged)
      case 'unknown': throw new Error('暂时无法核对这份副本，请检查磁盘连接和文件夹访问权限后重试。')
      default: throw new Error(unconfirmed)
    }
  }
  if (result.ok !== true) throw new Error(unconfirmed)
}
