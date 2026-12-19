// 改动包按归档文件的摘要寻址。文件快照摘要对应另一份数据，不能拿来下载。
export function archiveUrl(taskId:string, hash:string) {
  if (!taskId?.trim() || taskId === '.' || taskId === '..' || !/^[a-f0-9]{64}$/.test(hash)) return
  return '/api/tasks/'+encodeURIComponent(taskId)+'/pair/archive/'+hash
}

export async function readArchive(taskId:string, hash:string, signal:AbortSignal, get=fetch) {
  const url = archiveUrl(taskId,hash)
  if (!url) throw new Error('归档记录不完整，请重新打开任务核对。')
  signal.throwIfAborted()
  const response = await get(url,{signal,cache:'no-store',redirect:'error'})
  if (!response.ok) throw new Error(response.status === 404
    ? '找不到这版改动包，请在「管理」的「任务副本」里查看可用版本。'
    : '暂时无法读取这版改动包，请检查工作台连接后重试。')
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/zip') {
    throw new Error('没有收到 ZIP 文件，请重新打开任务核对。')
  }
  const bytes = await response.arrayBuffer()
  signal.throwIfAborted()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))
  signal.throwIfAborted()
  if (!bytes.byteLength || Array.from(digest,n=>n.toString(16).padStart(2,'0')).join('') !== hash) {
    throw new Error('下载内容与这版改动的记录不符，请重新核对任务。')
  }
  return new Blob([bytes],{type:'application/zip'})
}
