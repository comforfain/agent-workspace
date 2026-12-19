import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import type {PairRound} from '../shared/pair.ts'
import {diskFile, readRegular, snapshotHash, snapshotLimits, type CandidateSnapshot} from './competition-diff.ts'
import {exportArchive} from './export-archive.ts'
import {httpError} from './http-input.ts'
import {pairStore} from './pair-store.ts'
import type {Store} from './store.ts'
import {checkPaths} from './verification-store.ts'

type Copy = ReturnType<Store['projectCopies']>[number]
type History = {snapshot:CandidateSnapshot; source:string}
const invalid = () => httpError(409,'历史改动与这份副本的记录不一致，无法安全恢复。')
const digest = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex')

// 只识别本机 exportArchive 的固定布局。按预期顺序读取文本，再用原导出器逐字节复核整个包。
// 不使用压缩包中的路径访问磁盘，不解压，也不接受其它 ZIP 格式。
function archivedSnapshot(bytes:Buffer, baseCommit:string, round:PairRound):CandidateSnapshot {
  const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
  const entries:{path:string; content:string}[] = []
  let offset = 0
  function entry(path:string) {
    const start = offset + 30 + Buffer.byteLength(path)
    if (start > bytes.length) throw invalid()
    offset = start + bytes.readUInt32LE(offset + 18)
    if (offset > bytes.length) throw invalid()
    const data = bytes.subarray(start,offset)
    entries.push({path,content:decoder.decode(data)})
    return data
  }
  const manifest = JSON.parse(entry('changes.json').toString('utf8'))
  if (manifest.baseCommit !== baseCommit || manifest.snapshotHash !== round.snapshotHash ||
      !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > snapshotLimits.files ||
      manifest.files.length !== round.files.length) throw invalid()
  checkPaths(manifest.files)
  const recorded = new Map(round.files.map(file => [file.path,file.status]))
  const files:CandidateSnapshot['files'] = []
  for (const {path,status,mode,hash} of manifest.files) {
    if (recorded.get(path) !== status || !['added','modified','deleted'].includes(status) ||
        !['100644','100755'].includes(mode)) throw invalid()
    const content = status === 'deleted' ? null : entry('files/' + path)
    if ((content === null ? null : digest(content)) !== hash) throw invalid()
    files.push({path,status,mode,hash,content})
  }
  const hash = snapshotHash(baseCommit,files)
  // 从核实过的字段重新生成清单，拒绝重复键、额外字段和与原生归档不一致的文件描述。
  entries[0].content = JSON.stringify({baseCommit,snapshotHash:hash,
    files:files.map(({path,status,mode,hash}) => ({path,status,mode,hash}))},null,2)
  if (hash !== round.snapshotHash || !exportArchive(entries).equals(bytes)) throw invalid()
  return {baseCommit,hash,files}
}

async function pairHistory(dataDir:string, copy:Copy):Promise<History|undefined> {
  if (copy.slot !== 'A') return
  // download() 默认会尝试补存中断的协作记录。查询历史时始终使用只读入口。
  const history = pairStore(dataDir)
  const run = history.get(copy.taskId,true)
  const round = run?.rounds.at(-1)
  if (!run?.finishedAt || !['written','passed','attention'].includes(run.stage) || !round?.archiveHash) return
  if (!run.id || !/^[a-f0-9]{64}$/.test(round.archiveHash) ||
      (round.localReport && (round.localReport.slot !== 'A' || round.localReport.snapshotHash !== round.snapshotHash)) ||
      (run.mode !== 'solo' && (!round.review || (run.stage === 'passed' && round.review.verdict !== 'pass')))) throw invalid()
  const file = await diskFile(dataDir,'pairs/' + copy.taskId + '/' + round.archiveHash + '.zip',true)
  if (file?.kind !== 'regular') throw invalid()
  const bytes = await readRegular(file,2 * 1024 * 1024)
  if (!bytes || digest(bytes) !== round.archiveHash || !isDeepStrictEqual(run,history.get(copy.taskId,true))) throw invalid()
  return {snapshot:archivedSnapshot(bytes,copy.baseCommit,round),source:run.mode === 'solo' ? '单人修改归档' : '双人协作归档'}
}

// 只返回与这次执行绑定的完整快照。旧轮次、修复前版本和补丁都不能代替当前交付。
export async function historicalCopy(store:Store, dataDir:string, copy:Copy):Promise<History|undefined> {
  try {
    const task = store.tasks.get(copy.taskId)
    if (!task || task.status !== 'ready' || task.baseCommit !== copy.baseCommit ||
        !['A','B','C','web'].includes(copy.slot) ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(copy.baseCommit) ||
        copy.branch !== 'agent-workspace/' + copy.id + '/' + copy.slot) throw invalid()
    const target = store.competitions.target(task.id)
    if (!target) return
    if (!target.branch || target.head !== task.baseCommit) throw invalid()
    const record = store.competitions.get(task.id)
    if (copy.slot === 'web') {
      if (record?.fusion?.kind !== 'web' || !record.fusion.version) return
      const version = record.fusion.version
      const item = store.webVersions.get(record.id,version).iterations.find(i => i.id === copy.id)
      if (!item || item.number !== copy.iteration || item.path !== copy.path) throw invalid()
      if (item.status !== 'succeeded' || !item.finishedAt) return
      return {snapshot:store.webVersions.snapshot(record.id,version,item.id),source:'网页优化版'}
    }
    if (copy.id !== task.id || copy.iteration !== null) throw invalid()
    if (copy.slot === 'A' || copy.slot === 'B') {
      const workspace = task.workspaces.find(w => w.slot === copy.slot)
      if (workspace?.path !== copy.path || workspace.branch !== copy.branch) throw invalid()
    }
    if (!record) return await pairHistory(dataDir,copy)
    const candidate = record.candidates.find(c => c.slot === copy.slot)
    if (!candidate || candidate.path !== copy.path || candidate.branch !== copy.branch ||
        candidate.kind !== (copy.slot === 'C' ? 'fusion' : 'implementation')) throw invalid()
    const execution = candidate.executions.at(-1)
    if (!record.finishedAt || execution?.status !== 'succeeded' || !execution.finishedAt) return
    if (record.fusion?.kind === 'web' && record.fusion.version) {
      return {snapshot:store.webVersions.snapshot(record.id,record.fusion.version,copy.slot),source:'网页方案快照'}
    }
    const run = record.acceptance
    if (!run?.finishedAt || run.legacy) return
    const lane = run.lanes.find(l => l.slot === copy.slot)
    if (!lane?.snapshot) return
    if (lane.candidateId !== candidate.id || lane.executionId !== execution.id ||
        lane.snapshot.baseCommit !== task.baseCommit) throw invalid()
    return {snapshot:store.competitions.verifiedSnapshot(run,lane),source:'验收快照'}
  } catch {
    throw invalid()
  }
}
