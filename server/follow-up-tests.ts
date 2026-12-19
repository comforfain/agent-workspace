import {pageTestPlan, pageTestStore} from './page-tests.ts'
import {projectTestPlan, type TestOptions, type TestPlan, type TestRequest} from './project-test-plan.ts'
import {projectTestStore, type testReportStore} from './project-test-store.ts'

type PreviousTests = {python?:number; progress?:true; staleList?:true; incomplete?:true}
type ReadVersion = (input:TestRequest) => Promise<Pick<TestPlan,'version' | 'extra'> | undefined>

export async function previousTests(options:TestOptions, input:TestRequest): Promise<PreviousTests> {
  return readPreviousTests(options.dataDir, input, projectTestPlan(options), pageTestPlan(options))
}

// 调用方已锁定旧版。只核对历史记录的版本，不准备测试材料、不再次申请目录锁。
export async function readPreviousTests(dataDir:string, input:TestRequest, pythonPlan:ReadVersion,
  pagePlan:ReadVersion): Promise<PreviousTests> {
  const key = input.id + '/' + input.slot
  async function read<T extends {checkedAt:string}>(history:ReturnType<typeof testReportStore<T>>, plan:ReadVersion) {
    try {
      if (!history.has(key)) return
      const version = await plan(input)
      if (version) return history.load(key, version.version, version.extra) ?? null
    } catch { /* 历史或版本无法核对，仍可继续修改。 */ }
    return null
  }
  const [python, page] = await Promise.all([
    read(projectTestStore(dataDir), pythonPlan),
    read(pageTestStore(dataDir), pagePlan),
  ])
  const result: PreviousTests = {}
  if (python?.failed) result.python = python.failed
  if (page?.progress === 'fail') result.progress = true
  if (page?.staleList === 'fail') result.staleList = true
  if (python === null || page === null || python?.skipped || page?.progress === 'unknown' ||
      page?.staleList === 'unknown') result.incomplete = true
  return result
}
