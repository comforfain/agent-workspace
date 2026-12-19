import {createHash, randomUUID} from 'node:crypto'
import {lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {ProjectTestReport} from '../shared/project-tests.ts'

export function validTestCounts(value: Omit<ProjectTestReport, 'checkedAt'>, extra: number) {
  const {total, failed, skipped, files} = value
  return [total,failed,skipped,files].every(n => Number.isSafeInteger(n) && n >= 0) &&
    files >= extra && files > 0 && files <= 256 && total >= files && total <= 20000 && skipped + failed <= total
}

// 每个任务的每个方案只留最新数字。启动时先使旧报告失效，崩溃或超时都不能回到旧的“通过”。
export function projectTestStore(dataDir: string) {
  return testReportStore<ProjectTestReport>(dataDir, 'project-tests', (value,extra) => {
    const report = value as ProjectTestReport
    if (!validTestCounts(report,extra)) return
    const {checkedAt, total, failed, skipped, files} = report
    return {checkedAt, total, failed, skipped, files}
  })
}

export function testReportStore<T extends {checkedAt:string}>(dataDir: string, kind: 'project-tests'|'page-tests',
  decode: (value: unknown, extra: number) => T | undefined) {
  const root = join(dataDir, kind)
  const path = (key: string) => join(root, createHash('sha256').update(key).digest('hex') + '.json')
  return {
    has(key: string) {
      const dir = lstatSync(root, {throwIfNoEntry:false})
      if (!dir) return false
      if (!dir.isDirectory()) throw Error('补测记录目录无效。')
      return !!lstatSync(path(key), {throwIfNoEntry:false})
    },
    save(key: string, version: string, report?: T) {
      mkdirSync(root, {recursive:true, mode:0o700})
      if (!lstatSync(root).isDirectory()) throw Error('补测记录目录无效。')
      const tmp = join(root, randomUUID() + '.tmp')
      writeFileSync(tmp, JSON.stringify({version,report}), {flag:'wx',mode:0o600,flush:true})
      renameSync(tmp, path(key))
    },
    load(key: string, version: string, extra: number): T | undefined {
      try {
        if (!lstatSync(root).isDirectory()) return
        const file = path(key)
        const info = lstatSync(file)
        if (!info.isFile() || info.nlink !== 1 || info.size > 1024) return
        const data = JSON.parse(readFileSync(file,'utf8'))
        if (data.version !== version || !data.report) return
        const {checkedAt} = data.report
        if (typeof checkedAt !== 'string' || new Date(checkedAt).toISOString() !== checkedAt) return
        return decode(data.report,extra)
      } catch { return }
    }
  }
}
