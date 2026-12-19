import { parentPort, workerData } from 'node:worker_threads'
import type { LocalCheck, LocalReport } from '../shared/local-checks.ts'
import { fileChecks } from './file-checks.ts'
import { jobPageChecks, jobPageSupport } from './job-page-checks.ts'
import type { CheckInput } from './local-checks.ts'

async function checkFiles(inputs: CheckInput[]) {
  const checks: LocalReport['checks'] = []
  for (const {file, before, after, skipPage} of inputs) {
    const add = (item: LocalCheck) => checks.push({...item, file})
    const old = before && Buffer.from(before)
    const current = after && Buffer.from(after)
    for (const item of fileChecks(file, old, current)) add(item)
    if (skipPage || !/\.html?$/i.test(file)) continue
    const original = old?.toString('utf8') ?? ''
    const page = current?.toString('utf8') ?? ''
    const prior = jobPageSupport(original)
    const next = jobPageSupport(page)
    if (!prior.list && !next.list && file !== 'dns_rule_engine/web_ui.html') continue
    const baseline = original ? await jobPageChecks(original) : []
    const result = await jobPageChecks(page)
    for (const item of result) {
      const previous = baseline.find(c => c.id === item.id)
      // 控件改名、脚本无法执行等只表示验证不了。不要声称它坏了，也不能算通过。
      if (previous?.status === 'pass' && item.status === 'skip') {
        add({...item, unverified:true, detail:'原来能试这项操作，这一版没能试到。请确认功能还在。'})
      } else if (previous?.status === 'pass' && item.status === 'fail') {
        add({...item, detail:'原来正常，这次没通过。' + item.detail})
      } else if (previous?.status === 'fail' && item.status === 'pass') {
        add({...item, detail:'原来没通过，现在正常了。' + item.detail})
      } else if (previous?.status === 'fail' && item.status === 'fail') {
        add({...item, detail:'原来的问题还在。' + item.detail})
      } else add(item)
    }
  }
  return checks
}

if (parentPort) parentPort.postMessage(await checkFiles(workerData))
