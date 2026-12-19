import {randomUUID} from 'node:crypto'
import {lstat, mkdir, opendir, realpath, stat} from 'node:fs/promises'
import {basename, dirname, isAbsolute, join, relative} from 'node:path'
import {isWindowsProjectPath, projectNameError} from '../shared/project-name.ts'
import {httpError, inputString} from './http-input.ts'
import type {Scheduler} from './scheduler.ts'
import type {Store} from './store.ts'

export async function projectDirectory(value: string) {
  if (process.platform === 'win32' ? !isWindowsProjectPath(value) : !isAbsolute(value)) {
    throw httpError(400, '请粘贴完整的文件夹路径。可以从文件资源管理器的地址栏复制。')
  }
  try {
    const path = await realpath(value)
    if ((await stat(path)).isDirectory()) return path
  } catch { throw httpError(400, '打不开这个文件夹，请检查路径和访问权限。') }
  throw httpError(400, '请选择项目文件夹。选了单个文件时，请改选它所在的目录。')
}

// 准备初始版本时不能嵌套在已有仓库里。建目录之前就检查，避免留下无法开始任务的项目。
export async function hasParentRepository(root: string) {
  for (let parent = dirname(root); ; parent = dirname(parent)) {
    if (basename(parent).toLowerCase() === '.git') return true
    try {
      await lstat(join(parent, '.git'))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw httpError(400, '无法检查保存位置，请确认有权访问上级文件夹。')
    }
    if (parent === dirname(parent)) return false
  }
}

async function requireIndependentLocation(path: string) {
  if (await hasParentRepository(path)) throw httpError(409, '保存位置在已有 Git 项目内。请改选这个项目外的文件夹。')
}

export async function registerEmptyProject(store: Store, path: string) {
  await requireIndependentLocation(path)
  return addEmptyDirectory(store, path)
}

async function addEmptyDirectory(store: Store, path: string) {
  let hasEntries: boolean
  try {
    await using folder = await opendir(path, {bufferSize: 1})
    hasEntries = !!await folder.read()
  } catch { throw httpError(400, '无法检查文件夹内容，请核对路径和访问权限。') }
  if (hasEntries) throw httpError(409, '这个文件夹里已有内容。请选择其他空文件夹，或改为修改已有项目。')
  return store.addProject(path, {requireNew:true})
}

export async function createProject(store: Store, scheduler: Scheduler, body: unknown) {
  const name = (body as {name?:unknown} | null)?.name
  if (typeof name !== 'string') throw httpError(400, '请填写项目名称。')
  const problem = projectNameError(name)
  if (problem) throw httpError(400, problem)
  if (Object.keys(body as object).length !== 2) throw httpError(400, '请填写项目名称并选择保存位置。')
  const parent = await projectDirectory(inputString(body, 'parentPath', 8192))
  const target = join(parent, name)
  const id = randomUUID()
  const release = scheduler.acquire({taskId:id, runId:id, kind:'prepare', paths:[target], slots:0})
  try {
    await requireIndependentLocation(target)
    // 即使用户移走了旧项目，也不能让新目录承接原项目的任务和会话。
    if (store.getProjectByPath(target)) throw httpError(409, '这个位置已有项目记录，请换一个项目名称或保存位置。')
    try {
      // 单层、排他创建。即使两次请求同时到达，也不能把已经存在的目录当成新项目。
      await mkdir(target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw httpError(409, '这里已有同名文件或文件夹，请换一个项目名称或保存位置。')
      if (code === 'ENAMETOOLONG') throw httpError(400, '项目路径太长，请缩短名称或选择层级更少的保存位置。')
      throw httpError(400, '无法创建文件夹，请检查保存位置、写入权限和磁盘空间。')
    }
    try {
      if (!(await lstat(target)).isDirectory() || relative(target, await realpath(target))) {
        throw httpError(409, '新建的文件夹位置已改变，请重新检查保存位置。')
      }
      return await addEmptyDirectory(store, target)
    } catch (error) {
      // 目录创建后可能已有用户文件。登记失败时保留目录，允许核对后通过空目录入口补登。
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 409) throw error
      throw httpError(409, '已创建文件夹，但没能确认项目已添加。请先查看项目列表，如未添加，可选择刚创建的空文件夹。')
    }
  } finally { release() }
}
