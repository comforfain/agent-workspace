import {checkVersion, recommendChecks, validLocalReport, type LocalReport} from '../shared/local-checks.ts'
import type {PageTestState} from '../shared/page-tests.ts'
import type {ProjectTestState} from '../shared/project-tests.ts'
import type {TestInventory} from '../shared/test-inventory.ts'

type Pending = {status: 'checking' | 'offline' | 'stale' | 'starting'}
export type VerdictInput = {
  slot: string
  hash: string
  local?: LocalReport
  inventory?: TestInventory
  python?: ProjectTestState | Pending
  page?: PageTestState | Pending
  review?: 'pass' | 'changes' | 'uncertain'
  caution?: boolean
  applied?: boolean
  pendingFollowUp?: boolean
  trialIssue?: boolean
  assistantIssue?: boolean
  preview?: 'issue'|'mismatch'
}
type Tone = 'ok' | 'warn' | 'neutral'
export const reviewRepair = '逐条核对 B 提出的修改意见，复现问题后修复并复测。'

// 旧记录和刚返回的验收报告必须使用同一套校验，才能参与结果判断。
function matchesVersion(local: LocalReport, slot: string, hash: string) {
  return !!hash && !!local && local.slot === slot && local.snapshotHash === hash && local.version === checkVersion
}

export {validLocalReport}

export function validInventory(inventory: TestInventory): boolean {
  return !!inventory && ['complete','unknown','missing'].includes(inventory.status) &&
    Number.isSafeInteger(inventory.missingCount) && inventory.missingCount >= 0 &&
    (inventory.status !== 'complete' || inventory.missingCount === 0) &&
    (inventory.status !== 'missing' || inventory.missingCount > 0) &&
    Array.isArray(inventory.samples) && inventory.samples.every(s => typeof s === 'string')
}

export function resultVerdict({slot, hash, local, inventory, python, page, review, caution, applied, pendingFollowUp, trialIssue, preview, assistantIssue}: VerdictInput) {
  const repair: string[] = []
  const supplement: string[] = []
  const verdict = (tone: Tone, headline: string, detail: string) =>
    ({tone, headline, detail, repair, ...(supplement.length && {supplement:supplement.join('')})})
  const supplements = [python, page]
  const mismatch = () => verdict('warn', '检查记录和这版对不上', '请重新打开任务，再检查当前版本。')
  if (!hash) return mismatch()
  // 按来源隔离错配的记录，保留其他同版检查实际发现的问题。
  const invalidLocal = local && !validLocalReport(local, slot, hash) &&
    !(matchesVersion(local, slot, hash) && Array.isArray(local.checks) && !local.checks.length)
  const invalidInventory = inventory && !validInventory(inventory)
  const wrongList = python?.status === 'done' && (!inventory || invalidInventory ||
    inventory.status === 'unknown' || python.extra !== inventory.missingCount)
  const py = python?.status === 'done' && python.snapshotHash === hash && !wrongList ? python.report : undefined
  const js = page?.status === 'done' && page.snapshotHash === hash ? page.report : undefined
  const failure = invalidLocal ? undefined : local?.checks.find(c => c.status === 'fail')
  // 摘要和修复要求共用同版校验。这里只说明实际测到的范围，原始输出仍留在检查记录里。
  if (py && (py.failed || py.skipped)) {
    const parts = [py.failed && py.failed+' 项没通过',py.skipped && py.skipped+' 项跳过'].filter(Boolean)
    supplement.push('Python 测试的 '+py.total+' 项中有 '+parts.join('，')+'。')
  }
  if (js?.progress === 'fail') supplement.push('列表加载慢时，进度显示或再次运行没通过检查。')
  if (js?.staleList === 'fail') supplement.push('旧列表晚到时，页面可能显示过期的任务状态。')
  if (js?.progress === 'unknown') supplement.push('还没测到列表加载慢时的进度显示。')
  if (js?.staleList === 'unknown') supplement.push('还没测到旧列表晚到时的表现。')
  // 草稿只使用统计和预先定义的检查项，不转发脚本输出、文件路径或审查原文。
  if (py?.failed) repair.push('请复现并修复 Python 补测中没通过的 ' + py.failed + ' 项，再跑一遍相关测试。')
  if (js?.progress === 'fail') repair.push('任务列表加载慢时，也要及时显示任务进度，完成后要能再次运行。')
  if (js?.staleList === 'fail') repair.push('旧列表晚到时，不能覆盖新结果或让已完成的任务重新显示为进行中。')
  if (review === 'changes') repair.push(reviewRepair)
  if (failure || repair.length) {
    const issue = failure ? '「' + failure.label + '」没通过' : py?.failed ? 'Python 补测发现问题'
      : js?.progress === 'fail' || js?.staleList === 'fail' ? '网页脚本检查没通过' : 'B 建议修改这版'
    return verdict('warn', issue, applied ? '这版已经用到原项目，建议先修好再复测。' : '建议先修好再复测，暂时别用到原项目。')
  }
  if (invalidLocal || supplements.some(s => s && (s.status === 'stale' || ('snapshotHash' in s && s.snapshotHash !== hash)))) {
    return mismatch()
  }
  if (invalidInventory) return verdict('warn', '测试文件清单不完整', '请重新核对这版的测试文件。')
  if (wrongList) {
    return verdict('warn', '补测和当前文件清单对不上', '请重新核对测试文件后再补测。')
  }
  if (trialIssue) return verdict('warn', '你在试用时发现了问题', '自动检查只覆盖部分操作。建议先修好你遇到的问题，再试一次。')
  if (preview === 'mismatch') return verdict('warn','网页检查和当前版本对不上','请刷新预览，重新检查网页操作。')
  if (preview === 'issue') return verdict('warn','网页操作还需要核实','先看网页检查记录，再试试有疑问的操作。')
  if (review === 'uncertain') return verdict('warn', 'B 还有疑问', '先看看 B 的意见，试试提到的功能。')
  if (local?.checks.some(c => c.unverified)) {
    return verdict('warn', '上次的问题还没核实', '这次没有测到原先出问题的地方，请再试一次。')
  }
  if (caution) return verdict('warn', '还有疑问需要核实', '先看看审查意见和没测到的地方。')
  if (supplements.some(s => s?.status === 'offline')) {
    return verdict('warn', '暂时查不到补测结果', '请重新查看检查记录，不用重复启动测试。')
  }
  if (supplements.some(s => s?.status === 'blocked' || s?.status === 'error')) {
    return verdict('warn', '有些检查没能完成', '请先查看下方提示，确认原因后再试。')
  }
  if (supplements.some(s => s?.status === 'starting' || s?.status === 'running' || s?.status === 'checking')) {
    return verdict('neutral', '正在核对检查结果', '请等检查结束再决定下一步。')
  }
  if (py?.skipped) return verdict('warn', 'Python 补测跳过了部分测试', '请核实跳过的测试是否涉及这次改动。')
  if (js && (js.progress !== 'pass' || js.staleList !== 'pass')) {
    return verdict('warn', '网页有些情况没测到', '请查看网页脚本检查，手动试试没测到的操作。')
  }
  if (python?.status === 'done' && !py || page?.status === 'done' && !js) {
    return verdict('warn', '补测记录不完整', '请重新查看这版的补测结果。')
  }
  if (pendingFollowUp) return verdict('warn', '上次的问题还需要核对', '看看上次还有哪些没测到，试试相关操作后再决定。')
  if (assistantIssue) return verdict('warn', '助手提到有检查没通过', '展开助手说明，核对具体问题。本机检查可能没测到同一项。')
  if (!inventory || inventory.status === 'unknown') {
    return verdict('neutral', '还没核对清楚测试文件', '请再检查一次，确认副本有没有漏掉测试文件。')
  }
  if (python?.status === 'ready' || (inventory.status === 'missing' && !py)) {
    return verdict('neutral', '有些测试文件没带进副本', '确认信任这版代码和测试文件后，可以单独补测。')
  }
  if (page?.status === 'ready') return verdict('neutral', '网页脚本还没检查', '可以再试试列表加载慢和旧结果晚到这两种情况。')
  if (!local?.checks.length) return verdict('neutral', '还没有这版的检查结果', '建议先试试这次改动涉及的功能。')
  if (local.checks.some(c => c.status !== 'pass')) {
    return verdict('neutral', '有些内容没测到', '展开检查详情，手动试试没测到的地方。')
  }
  if (recommendChecks([local]).tone !== 'ok') {
    return verdict('neutral', '文件检查通过了', '工作台还没试过改动的功能，建议亲自试一下。')
  }
  return verdict('ok', '试过的功能都正常', applied ? '结果只针对当时采用的版本，之后的改动没有检查。'
    : '建议再试试自己最常用的操作，确认合适后再用到原项目。')
}
