import {lstat, opendir, realpath} from 'node:fs/promises'
import {homedir} from 'node:os'
import {dirname, isAbsolute, join, relative} from 'node:path'
import type {TestInventory} from '../shared/test-inventory.ts'
import {excludeProjectPath, sensitiveContents} from './project-scope.ts'
import {git} from './worktrees.ts'

const limit = {entries: 24000, directories: 1200, depth: 24, tests: 5000, samples: 4}
const skipDirectory = /^(?:vendor|bower_components|site-packages|dist-packages|\.pnpm|\.bundle|obj|out|\.?tmp|temp)$/i
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
const unknown = (): TestInventory => ({status:'unknown', missingCount:0, samples:[]})

function isTest(name: string, parent: string) {
  if (/^(?:test(?:s|_.+)?|.+_test)\.py$/i.test(name)) return true
  if (/\.[cm]?[jt]sx?$/i.test(name)) {
    return /(?:^|[._-])(?:test|spec)(?:[._-]|$)/i.test(name) || /(?:^|\/)(?:__tests__|test)$/i.test(parent)
  }
  return /(?:_test\.(?:go|rs|rb|dart)|_spec\.rb|(?:Tests?|Spec)\.(?:java|kt|scala|swift|cs|php))$/.test(name)
}

function canDisplay(path: string) {
  return path.length <= 180 && /^[\p{L}\p{M}\p{N} ._/-]+$/u.test(path) &&
    !/(?:^|[./_-])(?:secrets?|passwords?|passwd|tokens?|credentials?|(?:api|private)[_-]?keys?)(?:[./_-]|$)/i.test(path) &&
    !sensitiveContents(Buffer.from(path))
}

const statIfPresent = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error
  return undefined
})

// 只枚举普通文件名。不能用 git status 查找遗漏，它恰好会隐藏被忽略的测试。
async function localTests(root: string) {
  const queue = ['']
  const tests: string[] = []
  let entries = 0
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i], path = join(root, parent)
    if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) return
    if (parent && await statIfPresent(join(path, '.git'))) continue
    for await (const item of await opendir(path)) {
      if (++entries > limit.entries) return
      const name = item.name
      if (item.isSymbolicLink() || excludeProjectPath(name)) continue
      if (/[\\\x00-\x1f\uFFFD]/.test(name)) return
      const file = parent ? parent + '/' + name : name
      if (item.isDirectory() && !skipDirectory.test(name)) {
        if (queue.length >= limit.directories || file.split('/').length > limit.depth) return
        queue.push(file)
      } else if (item.isFile() && isTest(name, parent)) {
        if (tests.length >= limit.tests) return
        tests.push(file)
      }
    }
  }
  return tests
}

// 首次准备时由调用方提供即将保存的文件，无须在原目录初始化 Git 或修改忽略规则。
// 复查旧任务时，当前已提交的测试（包括后来新增的）不算本机私有漏项。
export async function inspectTestInventory(project: string, initialExcluded?: readonly string[],
  plannedFiles?: readonly string[], baseCommit?: string): Promise<TestInventory> {
  try {
    if (!isAbsolute(project) || dirname(project) === project || !relative(project, homedir()) ||
        (baseCommit !== undefined && !commit.test(baseCommit))) return unknown()
    const preparing = initialExcluded !== undefined
    if (preparing && !plannedFiles) return unknown()
    const tests = await localTests(project)
    if (!tests) return unknown()
    const marker = await statIfPresent(join(project, '.git'))
    if ((!marker && !preparing) || (marker && !marker.isDirectory() && !marker.isFile())) return unknown()
    const covered = new Set(plannedFiles?.map(key))
    function include(names: string) {
      for (const name of names.split('\0')) if (name) covered.add(key(name))
    }
    if (marker && tests.length) {
      if (preparing) {
        include(await git(project, ['ls-files', '--cached', '-z']))
      } else {
        const current = (await git(project, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
        if (!commit.test(current)) return unknown()
        for (const id of new Set([current, baseCommit ?? current])) {
          include(await git(project, ['ls-tree', '-rz', '--name-only', id]))
        }
      }
    }
    const excluded = new Set(initialExcluded?.map(path => key(path.replace(/\/$/, ''))))
    const missing = tests.filter(file => {
      const path = key(file)
      if (!covered.has(path)) return true
      if (!excluded.size) return false
      const parts = path.split('/')
      return parts.some((_, i) => excluded.has(parts.slice(0, i + 1).join('/')))
    })
    const samples = missing.sort().filter(canDisplay).slice(0, limit.samples)
    return {status:missing.length ? 'missing' : 'complete', missingCount:missing.length, samples}
  } catch {
    // 目录无权读取、文件并发变化、版本不可达等都不能声称核对完整。
    return unknown()
  }
}
