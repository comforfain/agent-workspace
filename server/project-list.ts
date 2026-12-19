import {randomUUID} from 'node:crypto'
import {closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {httpError} from './http-input.ts'

const maxBytes = 1024 * 1024
const projectId = (id: unknown): id is string => typeof id === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
const changed = () => httpError(409, '无法核对已保存的项目列表，请检查工作台数据目录后重启。')

function readList(directory: string, file: string) {
  const dir = lstatSync(directory, {throwIfNoEntry:false})
  if (!dir) return
  if (!dir.isDirectory()) throw changed()
  const info = lstatSync(file, {throwIfNoEntry:false})
  if (!info) return
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw changed()
  return readFileSync(file, 'utf8')
}

function decode(text: string) {
  const data = JSON.parse(text)
  const ids: unknown = data?.removedProjectIds
  if (data?.version !== 1 || Object.keys(data).length !== 2 || !Array.isArray(ids) || !ids.every(projectId)) throw changed()
  const result = new Set(ids)
  if (result.size !== ids.length) throw changed()
  return result
}

function saveList(directory: string, file: string, text: string, previous?: string) {
  if (Buffer.byteLength(text) > maxBytes) throw httpError(409, '项目列表已满，请先还原部分项目。')
  const temp = join(directory, 'project-list-' + randomUUID() + '.tmp')
  let owned = false
  try {
    if (readList(directory, file) !== previous) throw changed()
    mkdirSync(directory, {recursive:true, mode:0o700})
    const fd = openSync(temp, 'wx', 0o600)
    owned = true
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    // 落盘可能需要等待，提交前再核对一次，避免覆盖期间被外部改动的记录。
    if (readList(directory, file) !== previous) throw changed()
    renameSync(temp, file)
  } catch (error) {
    // 只清理本次独占创建的临时文件，保留上次成功保存的列表。
    if (owned) {
      try { unlinkSync(temp) } catch { /* 写入失败时优先报告原错误。 */ }
    }
    if (error instanceof Error && 'statusCode' in error) throw error
    throw httpError(409, '项目列表未保存，请检查工作台数据目录的权限和剩余空间。')
  }
}

// 每个数据目录由单个工作台实例持有。列表仅记录显示偏好，项目及其历史仍由原存储管理。
export function createProjectList(dataDir?: string) {
  const file = dataDir && join(dataDir, 'project-list.json')
  let ids = new Set<string>()
  let previous: string | undefined
  let damaged = false
  if (file && dataDir) {
    try {
      previous = readList(dataDir, file)
      if (previous !== undefined) ids = decode(previous)
    } catch {
      // 格式未知或无法读取时先显示全部项目，保留原文件等待用户检查。
      damaged = true
    }
  }

  function setRemoved(id: string, removed: boolean) {
    if (!projectId(id) || typeof removed !== 'boolean') throw httpError(400, '项目列表参数无效。')
    if (ids.has(id) === removed) return
    const next = new Set(ids)
    if (removed) next.add(id)
    else next.delete(id)
    if (file && dataDir) {
      if (damaged) throw changed()
      const text = JSON.stringify({version:1, removedProjectIds:[...next]})
      saveList(dataDir, file, text, previous)
      previous = text
    }
    ids = next
  }
  return {removed: () => [...ids], setRemoved}
}
