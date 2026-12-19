import {createHash} from 'node:crypto'
import type {FastifyInstance} from 'fastify'
import type {PageTestOutcome, PageTestReport} from '../shared/page-tests.ts'
import {baseFiles} from './competition-diff.ts'
import {pageTestSource} from './page-test-source.ts'
import {runPageTests} from './project-js-runner.ts'
import {TestPlanBlocked, testSelection, type TestOptions, type TestPlan, type TestRequest} from './project-test-plan.ts'
import {testReportStore} from './project-test-store.ts'
import {registerTestRoutes} from './project-tests.ts'

const scriptPath = 'tests/test_web_ui_races.js'
const fallback = '没能完成网页脚本检查。请重新打开任务后再试。'
type PageInputs = {html:string; script:string}
type ReadPagePlan = (input:TestRequest) => Promise<TestPlan<PageInputs> | undefined>

export function pageTestPlan(options: TestOptions): ReadPagePlan {
  return async input => {
    const {task,project,identity,changes,withSnapshot} = testSelection(options,input)
    const change = changes.find(f => f.path.toLowerCase() === scriptPath)
    if (change && (change.path !== scriptPath || !['modified','added'].includes(change.status))) {
      throw new TestPlanBlocked('这版的网页测试文件被移除或改了类型，不能确认检查结果。')
    }
    if (!change && !(await baseFiles(project,task.baseCommit,[scriptPath])).has(scriptPath)) return
    // 脚本和页面完全取自提交和本次差异。Python 的额外本地文件不影响网页检查，也不会进入它的沙箱。
    const version = createHash('sha256').update(JSON.stringify(['page-tests-v1',project,identity])).digest('hex')
    return {version, extra:0, prepare:signal => withSnapshot(signal, async snapshot => {
      const inputs = await pageTestSource(project,snapshot).catch(error => {
        if (error?.statusCode === 409) throw new TestPlanBlocked(error.message)
        throw new TestPlanBlocked(fallback)
      })
      if (!inputs) throw new TestPlanBlocked(fallback)
      return inputs
    })}
  }
}

function decode(value: unknown): PageTestReport | undefined {
  if (!value || typeof value !== 'object') return
  const {progress, staleList, checkedAt} = value as PageTestReport
  const valid = (v: PageTestOutcome) => v === 'pass' || v === 'fail' || v === 'unknown'
  if (valid(progress) && valid(staleList)) return {progress,staleList,checkedAt}
}

export function pageTestStore(dataDir: string) {
  return testReportStore<PageTestReport>(dataDir,'page-tests',decode)
}

export function registerPageTests(app: FastifyInstance, read: ReadPagePlan, dataDir: string, run = runPageTests) {
  return registerTestRoutes<PageInputs,PageTestReport>(app, {
    kind:'page-tests',read,timeout:45_000,fallback,
    history:pageTestStore(dataDir),
    async evaluate({html,script},signal) {
      const result = await run(html,script,signal)
      const report = decode({...result,checkedAt:new Date().toISOString()})
      if (!report) throw new TestPlanBlocked(fallback)
      return report
    },
  })
}
