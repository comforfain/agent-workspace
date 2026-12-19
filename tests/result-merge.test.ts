import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { Competition } from '../server/competition-store.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import type { MergePreview } from '../shared/merge.ts'
import { pairActive, type PairRun } from '../shared/pair.ts'
import type { PreviewResponse } from '../shared/preview.ts'
import type { ProjectTrialTarget } from '../shared/project-trial.ts'
import type { ResultSummary } from '../shared/result-summary.ts'
import type { LocalReport } from '../shared/local-checks.ts'
import type { AppliedRepair } from '../shared/follow-up.ts'
import type { TestInventory } from '../shared/test-inventory.ts'
import {loadComponent} from './render-component.ts'
import {compareResults, type CompareInput} from '../web/result-comparison.ts'

const runtime = {name: 'fixture', installed: true, version: 'test'}
const timeout = {timeout: 120_000}
type ReadRunner = NonNullable<Parameters<typeof nativeAgents>[0]['startRun']>

async function setup(t: TestContext, mode: ProjectTrialTarget['mode'], compareBoth = false,
  write?: (cwd: string, selected: boolean) => Promise<void>, read?: ReadRunner) {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-res-'))
  const project = join(temp.path, 'repo'), dataDir = join(temp.path, 'data'), desktopRoot = join(temp.path, 'work')
  await mkdir(project)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], {cwd: project, windowsHide: true, env: {...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0'}})).stdout.trim()
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  const note = (root = project) => join(root, 'note.txt')
  await writeFile(note(), 'base\n')
  await writeFile(join(project, 'obsolete.txt'), 'obsolete\n')
  await git('add', '--', 'note.txt', 'obsolete.txt')
  await git('commit', '-m', 'base')
  const tree = () => git('rev-parse', 'HEAD^{tree}')
  const head = () => git('rev-parse', 'HEAD')
  const baseTree = await tree()
  let selected: string
  const agents = nativeAgents({
    runtimes: {codex: runtime, antigravity: runtime},
    models: [{model: 'writer', efforts: ['low']}, {model: 'reviewer', efforts: ['low']}],
    startRun(input) {
      if (read) return read(input)
      assert.equal(mode, 'pair')
      input.onEvent({kind: 'assistant', text: JSON.stringify({verdict: 'uncertain', summary: '请试用后决定。', findings: []})})
      return {done: Promise.resolve({ok: true, cancelled: false}), cancel() {}}
    },
    startWrite({cwd}) {
      const done = (async () => {
        if (write) {
          await write(cwd, selected === cwd)
        } else if (compareBoth) {
          const good = String.raw`export function countTasks(text) {
            const entries = [...text.matchAll(/^[ \t]*- \[([ xX])\](?=[ \t]|$)/gm)]
            const done = entries.filter(match => match[1] !== ' ').length
            return {total:entries.length,done,open:entries.length-done}
          }`
          await writeFile(join(cwd,'task-count.mjs'), selected === cwd ? good :
            'export function countTasks() {return {total:0,done:0,open:0}}')
        } else if (selected === cwd) {
          await writeFile(note(cwd), 'updated\n')
          await writeFile(join(cwd, 'new.txt'), 'added\n')
          await unlink(join(cwd, 'obsolete.txt'))
        }
        return {ok: true, cancelled: false}
      })()
      return {done, cancel() {}}
    },
  })
  async function open() {
    const store = new Store(join(dataDir, 'workspace.sqlite'))
    const instance = await createApp({store, agents, dataDir, desktopRoot, defaultProjectPath: project})
    instance.addHook('onClose', async () => store.close())
    return instance
  }
  let app = await open()
  t.after(async () => { await app.close(); await temp.remove() })
  const post = (url: string, payload: object = {}) => app.inject({method: 'POST', url, payload})
  const get = async <T>(url: string) => {
    const response = await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<T>()
  }
  const projectId = (await app.inject('/api/state')).json().projects[0].id
  const created = await post('/api/projects/' + projectId + '/tasks', {title: '更改说明', goal: '修改说明', acceptance: '显示说明'})
  assert.equal(created.statusCode, 201, created.body)
  const base = '/api/tasks/' + created.json<Task>().id
  const approved = await post(base + '/approve')
  assert.equal(approved.statusCode, 200, approved.body)
  const task = approved.json<Task>()
  const choice = mode === 'pair' ? 'A' : 'B'
  selected = task.workspaces.find(w => w.slot === choice)!.path
  const binding = {agentId: 'codex', model: 'writer', reasoningEffort: 'low'}
  const started = await post(base + '/' + mode, mode === 'pair' ?
    {writer: binding, reviewer: {...binding, model: 'reviewer'}, confirmWrite: true, confirmReview: true, confirmRepair: true} : {confirmWrite: true})
  assert.equal(started.statusCode, 202, started.body)
  const url = base + '/result-merge'
  const status = async () => {
    const response = await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const current = async () => (await app.inject(base + '/competition')).json<{competition?: Competition; pair?: PairRun}>()
  const target = await (async (): Promise<ProjectTrialTarget> => {
    for (;;) {
      const {competition, pair} = await current()
      if (pair && !pairActive(pair.stage)) {
        assert.equal(pair.stage, 'attention', pair.error)
        return {mode, taskId: task.id, candidateId: pair.id, executionId: pair.id, snapshotHash: pair.rounds.at(-1)!.snapshotHash}
      }
      if (competition?.finishedAt) {
        assert.equal(competition.candidates.find(c => c.slot === 'A')?.executions.at(-1)?.files.length, compareBoth ? 1 : 0)
        assert.equal(competition.acceptance, undefined)
        const items = (await app.inject(base + '/preview')).json<PreviewResponse>().items
        const item = items.find(row => row.slot === 'B')!
        assert.ok('error' in item && item.snapshotHash, '普通程序无需 HTML 也可以采用')
        return {mode, taskId: task.id, candidateId: item.candidateId, executionId: item.executionId, snapshotHash: item.snapshotHash}
      }
      await delay(50)
    }
  })()
  const preview = async (operation: 'merge' | 'rollback' = 'merge') => {
    const response = await post(url + '/preview', {...target, operation})
    assert.equal(response.statusCode, 200, response.body)
    const result = response.json<{preview: MergePreview}>().preview
    assert.equal(result.choice, choice)
    assert.equal(result.snapshotHash, target.snapshotHash)
    return result
  }
  const confirm = (p: MergePreview, extra: object = {}) => post(url + '/confirm', {...target, operation: p.operation,
    previewId: p.id, expectedHead: p.head, confirm: true, ...extra})
  const check = (extra: object = {}) => post(base + '/result-check', {...target, slot:choice, confirm:true, ...extra})
  const listed = async (id = task.id) => {
    const {tasks} = await get<{tasks: {id:string; outcome?:string; pairStage?:PairRun['stage']}[]}>('/api/projects/' + projectId + '/tasks')
    const item = tasks.find(row => row.id === id)
    assert.ok(item, '列表中应保留对应任务')
    return item
  }
  return {base, url, task, post, get, git, binding, status, target, note, selected, tree, head, baseTree, preview, confirm, check, listed, project, dataDir,
    currentItems: async () => (await app.inject(base + '/preview')).json<PreviewResponse>().items,
    restart: async () => {await app.close(); app = await open()}}
}

test('验收两版从真实副本读取两个实现，建议先试功能通过的 B，不选版也不改原项目', timeout, async t => {
  const s = await setup(t,'competition',true)
  const {checkVersions} = await loadComponent<typeof import('../web/result-review.tsx')>('web/result-review.tsx')
  const choices = (await s.currentItems()).map(({slot,candidateId,executionId,snapshotHash}) => {
    assert.ok(snapshotHash)
    return {slot,target:{mode:'competition' as const,taskId:s.task.id,candidateId,executionId,snapshotHash}}
  })
  const rows:CompareInput[] = []
  await checkVersions(choices,new AbortController().signal,({slot,target},value) => {
    if ('phase' in value) return
    if ('error' in value) assert.fail(value.error)
    rows.push({slot,hash:target.snapshotHash,fresh:value.report,inventory:value.testInventory})
  },async (path,body) => {
    assert.equal('/api'+path,s.base+'/result-check')
    const r = await s.post('/api'+path,body as object)
    assert.equal(r.statusCode,200,r.body)
    return r.json()
  })
  const result = compareResults(rows)
  assert.equal(result.suggested,'B',JSON.stringify(result))
  assert.equal((await s.listed()).outcome, 'options', '验收建议不等于已选版或已采用')
  assert.equal(await s.head(),s.task.baseCommit)
  assert.deepEqual(await s.status(),{})
})

test('两版总结只读已确认的改动，拒绝重复调用，途中换版后丢弃意见', {timeout:60_000}, async t => {
  const answer = {
    items: [
      {slot:'A',change:'添加了任务统计入口。',risk:'不同清单可能总是得到相同数字。',tryIt:'增加一个未完成任务，看看数字是否变化。'},
      {slot:'B',change:'按勾选情况统计已完成的任务。',risk:'不常见的清单写法可能没有统计到。',tryIt:'勾选一个任务，再看完成数。'},
    ],
    choice:'B',reason:'B 会读取清单内容，再按勾选情况分别计算。',
  }
  const calls:Parameters<ReadRunner>[0][] = []
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let beforeReply: (() => Promise<void>) | undefined
  const s = await setup(t,'competition',true,undefined,input => {
    calls.push(input)
    const done = (async () => {
      if (calls.length === 1) {
        started.resolve()
        await resume.promise
      }
      await beforeReply?.()
      input.onEvent({kind:'assistant',text:JSON.stringify(answer)})
      return {ok:true,cancelled:false}
    })()
    return {done,cancel:() => resume.resolve()}
  })
  const items = (await s.currentItems()).sort((a,b) => a.slot.localeCompare(b.slot))
  assert.deepEqual(items.map(item => item.slot),['A','B'])
  const targets = items.map(({candidateId,executionId,snapshotHash}) => {
    assert.ok(snapshotHash)
    return {mode:'competition' as const,taskId:s.task.id,candidateId,executionId,snapshotHash}
  })
  const url = s.base + '/result-summary'
  const request = {targets,confirm:true}
  assert.equal((await s.post(url,{targets})).statusCode,400)
  assert.equal((await s.post(url,{...request,confirm:false})).statusCode,400)
  assert.equal((await s.post(url,{...request,targets:[{...targets[0],snapshotHash:targets[1].snapshotHash},targets[1]]})).statusCode,409)
  assert.equal(calls.length,0)

  // 等模拟助手实际收到两份材料后再发第二次，避免靠延迟碰运气。
  const pending = s.post(url,request)
  try {
    await Promise.race([started.promise,pending.then(response => assert.fail(response.body))])
    assert.equal((await s.post(url,request)).statusCode,409)
    assert.equal(calls.length,1)
    const input = calls[0]
    assert.equal(input.nativeSessionId,null)
    assert.deepEqual(await readdir(input.cwd),[])
    const brief = JSON.parse(input.prompt.split('\n').at(-1)!)
    assert.equal(brief.goal,s.task.goal)
    assert.equal(brief.acceptance,s.task.acceptance)
    assert.deepEqual(brief.items.map((item:{slot:string})=>item.slot),['A','B'])
    assert.match(brief.items[0].files[0].patch,/total:0/)
    assert.match(brief.items[1].files[0].patch,/matchAll/)
    assert.doesNotMatch(input.prompt,/aw-res-/)
  } finally {
    resume.resolve()
  }
  const response = await pending
  assert.equal(response.statusCode,200,response.body)
  const result = response.json<ResultSummary>()
  assert.deepEqual(result.targets,targets)
  assert.deepEqual(result.items,answer.items)
  assert.equal(result.choice,answer.choice)
  assert.equal(result.reason,answer.reason)
  assert.deepEqual(await s.status(),{})
  const unchanged = await s.get<{competition:Competition}>(s.base + '/competition')
  assert.equal(unchanged.competition.review,undefined)
  assert.equal(unchanged.competition.acceptance,undefined)

  // 模拟用户在等待回复期间改写 B，不能将已经过期的比较结果返回页面。
  beforeReply = () => writeFile(join(s.selected,'task-count.mjs'),'export const next = true\n')
  const stale = await s.post(url,request)
  assert.equal(stale.statusCode,409,stale.body)
  assert.ok(!stale.body.includes(answer.reason))
  assert.equal(calls.length,2)
  assert.equal((await s.post(url,request)).statusCode,409)
  assert.equal(calls.length,2)
  assert.equal(await s.head(),s.task.baseCommit)
  assert.equal(await s.tree(),s.baseTree)
  assert.deepEqual(await s.status(),{})
})

test('一键验收只检查所选的当前版本，拒绝未确认、串版、额外参数、重复执行和副本变化', timeout, async t => {
  const s = await setup(t, 'competition')
  for (const bad of [{confirm:false}, {confirm:'true'}, {slot:'C'}, {slot:undefined}, {path:'test'}, {command:'test'},
    {snapshotHash:'short'}, {mode:'invalid'}, {taskId:'other'}, {candidateId:undefined}]) {
    assert.equal((await s.check(bad)).statusCode, 400)
  }
  assert.equal((await s.post(s.base + '/result-check?run=1', {...s.target, slot:'B', confirm:true})).statusCode, 400)
  for (const mismatch of [{mode:'pair'}, {candidateId:s.target.executionId}, {executionId:s.target.candidateId},
    {slot:'A'}, {snapshotHash:'a'.repeat(64)}]) {
    assert.equal((await s.check(mismatch)).statusCode, 409)
  }
  const both = await Promise.all([s.check(), s.check()])
  assert.deepEqual(both.map(r => r.statusCode).sort(), [200,409])
  const result = both.find(r => r.statusCode === 200)!.json<{report: LocalReport; testInventory: TestInventory}>()
  assert.deepEqual(Object.keys(result).sort(), ['report', 'testInventory'])
  assert.equal(result.report.snapshotHash, s.target.snapshotHash)
  assert.equal(result.report.slot, 'B')
  assert.equal(result.testInventory.status, 'complete')
  assert.ok(result.report.checks.some(c => c.file === 'note.txt' && c.id === 'conflict' && c.status === 'pass'))
  assert.ok(result.report.checks.some(c => c.file === 'obsolete.txt' && c.status === 'skip'))
  await writeFile(join(s.project, 'test_extra.py'), 'raise Exception("DO_NOT_RUN")')
  const fresh = await s.check()
  assert.equal(fresh.statusCode, 200, fresh.body)
  assert.deepEqual(fresh.json().testInventory, {status:'missing', missingCount:1, samples:['test_extra.py']})
  assert.notEqual(fresh.json().report.checkedAt, result.report.checkedAt)
  assert.doesNotMatch(fresh.body, /DO_NOT_RUN|aw-res-|updated\\n/)
  await writeFile(s.note(s.selected), 'changed\n')
  assert.equal((await s.check()).statusCode, 409)
  const item = (await s.currentItems()).find(item => item.slot === 'B')!
  assert.equal((await s.check({snapshotHash:item.snapshotHash})).statusCode, 409)
  assert.equal(await s.head(), s.task.baseCommit)
  assert.deepEqual(await s.status(), {})
})

test('无验收且 A 空结果，B 可预览采用；重启和副本变化后按提交准确撤销', timeout, async t => {
  const s = await setup(t, 'competition')
  const {target, post, url} = s
  assert.deepEqual(await s.status(), {})
  const payload = {...target, operation: 'merge'}
  assert.equal((await post(url + '/preview', {...payload, path: 'x'})).statusCode, 400)
  assert.equal((await post(url + '/preview', {...payload, executionId: target.candidateId})).statusCode, 409)
  assert.equal((await post(url + '/preview', {...payload, snapshotHash: '0'.repeat(64)})).statusCode, 409)
  const first = await s.preview()
  assert.ok(first.id, JSON.stringify(first.conflicts))
  assert.equal((await s.confirm(first, {confirm: false})).statusCode, 400)
  await writeFile(s.note(s.selected), 'external\n')
  assert.equal((await s.confirm(first)).statusCode, 409)
  const refreshed = (await s.currentItems()).find(item => item.slot === 'B')!
  assert.notEqual(refreshed.snapshotHash, target.snapshotHash)
  assert.equal((await post(url + '/preview', {...payload, snapshotHash: refreshed.snapshotHash})).statusCode, 409,
    '刷新后仍须核对执行结束时记录的补丁')
  await writeFile(s.note(s.selected), 'updated\n')
  assert.equal((await s.confirm(first)).statusCode, 409, '失败的确认也消耗票据')
  assert.equal(await s.head(), s.task.baseCommit)
  const next = await s.preview()
  assert.deepEqual(next.files.map(f => f.status).sort(), ['added', 'deleted', 'modified'])
  const applied = await s.confirm(next)
  assert.equal(applied.statusCode, 200, applied.body)
  assert.deepEqual(applied.json().target, target)
  assert.equal(applied.json().receipt.mergeCommit, await s.head())
  assert.equal(await readFile(s.note(), 'utf8'), 'updated\n')
  await writeFile(s.note(s.selected), 'changed after apply\n')
  await s.restart()
  assert.equal((await s.listed()).outcome, 'merged', '重启后按采用记录判断，不受副本后续改动影响')
  assert.deepEqual(await s.status(), applied.json())
  const adopted = await s.check()
  assert.equal(adopted.statusCode, 200, adopted.body)
  assert.equal(adopted.json().report.snapshotHash, target.snapshotHash, '采用后复查提交，不读取改过的副本')
  assert.equal((await post(url + '/preview', payload)).statusCode, 409)
  await writeFile(s.note(), 'user changes\n')
  const blocked = await s.preview('rollback')
  assert.equal(blocked.id, null)
  assert.ok(blocked.conflicts.length)
  assert.equal(await readFile(s.note(), 'utf8'), 'user changes\n')
  await writeFile(s.note(), 'updated\n')
  const undo = await s.preview('rollback')
  assert.ok(undo.id, JSON.stringify(undo.conflicts))
  const restored = await s.confirm(undo)
  assert.equal(restored.statusCode, 200, restored.body)
  assert.equal(restored.json().receipt.status, 'rolled_back')
  assert.equal((await s.listed()).outcome, 'rolled_back')
  assert.equal((await s.check()).statusCode, 409)
  assert.deepEqual(await s.status(), restored.json())
  assert.equal(await s.tree(), s.baseTree)
  assert.equal(await readFile(s.note(), 'utf8'), 'base\n')
  assert.equal((await s.confirm(undo)).statusCode, 409)
})

test('双人协作需人工判断的最终轮可采用，预览后原项目被修改时拒绝写入', timeout, async t => {
  const s = await setup(t, 'pair')
  const waiting = await s.listed()
  assert.equal(waiting.pairStage, 'attention')
  assert.equal(waiting.outcome, undefined)
  assert.equal((await s.check({slot:'B'})).statusCode, 409)
  assert.equal((await s.check({mode:'competition'})).statusCode, 409)
  const checked = await s.check()
  assert.equal(checked.statusCode, 200, checked.body)
  assert.equal(checked.json().report.slot, 'A')
  assert.equal(checked.json().report.snapshotHash, s.target.snapshotHash)
  assert.deepEqual(await s.status(), {})
  const first = await s.preview()
  assert.ok(first.id, JSON.stringify(first.conflicts))
  await writeFile(s.note(), 'user edit\n')
  assert.equal((await s.confirm(first)).statusCode, 409)
  assert.equal(await readFile(s.note(), 'utf8'), 'user edit\n')
  assert.equal(await s.head(), s.task.baseCommit)
  await writeFile(s.note(), 'base\n')
  const applied = await s.confirm(await s.preview())
  assert.equal(applied.statusCode, 200, applied.body)
  assert.equal(applied.json().receipt.status, 'merged')
  assert.equal(applied.json().choice, 'A')
  assert.equal((await s.listed()).outcome, 'merged', 'B 的旧疑问不能盖住后来的采用记录')
  await s.restart()
  assert.deepEqual(await s.status(), applied.json())
})

const repair = {title:'修复计数文件', feedback:'修好剩余的 JSON 格式错误，保留最新数字。', confirm:true}

test('已采用后修复并发只建一份，重启后找回同一回执，保留后续提交和旧问题的复验结果', timeout, async t => {
  const counts = (dir:string) => join(dir,'counts.json')
  const labels = (dir:string) => join(dir,'labels.json')
  const latest = '{"done":2,"open":}\n'
  const fixed = '{"done":2,"open":3}\n'
  const manual = '{"label":"已完成"}\n'
  const starts:string[] = []
  let repairing = false
  const s = await setup(t,'competition',false,async (cwd,selected) => {
    if (repairing) {
      const original = await readFile(counts(cwd),'utf8')
      starts.push(original)
      await writeFile(counts(cwd),original.replace('"open":}', '"open":3}'))
    } else if (selected) {
      await writeFile(counts(cwd),'{"done":1,"open":}\n')
      await writeFile(labels(cwd),'{"label":}\n')
    }
  })
  repairing = true
  const adopted = await s.confirm(await s.preview())
  assert.equal(adopted.statusCode,200,adopted.body)
  const mergeCommit = adopted.json().receipt.mergeCommit
  assert.equal(mergeCommit,await s.head())
  // 原副本已被改动，原项目也有更新。之前的问题必须从采用提交恢复，修复则从最新提交开始。
  await writeFile(counts(s.selected),'{}\n')
  await writeFile(counts(s.project),latest)
  await writeFile(labels(s.project),manual)
  await s.git('add','--','counts.json','labels.json')
  await s.git('commit','-m','Update counts and fix labels')
  const current = await s.head()
  assert.notEqual(current,mergeCommit)
  const tasks = '/api/projects/' + s.task.projectId + '/tasks'
  const requestId = randomUUID()
  const ordinary = await s.post(tasks,{title:repair.title,goal:repair.feedback,acceptance:s.task.acceptance,
    requestId,expectedBase:{branch:'main',baseCommit:current}})
  assert.equal(ordinary.statusCode,201,ordinary.body)
  const plain = await s.get<{appliedRepair?:unknown}>('/api/tasks/' + ordinary.json().id + '/competition')
  assert.equal(plain.appliedRepair,undefined,'同名且基准相同的普通任务没有来源关联')

  const url = s.base+'/repair-applied'
  const request = {...s.target,...repair,mergeCommit,requestId}
  const attempts = await Promise.all([s.post(url,request),s.post(url,request)])
  const [created,concurrent] = attempts.sort((a,b)=>b.statusCode-a.statusCode)
  assert.equal(created.statusCode,201,created.body)
  const receipt = {id:created.json().id,requestId}
  assert.deepEqual(created.json(),receipt)
  assert.equal(concurrent.statusCode,200,concurrent.body)
  assert.deepEqual(concurrent.json(),receipt)
  assert.notEqual(receipt.id,ordinary.json().id,'其他入口使用相同编号也不能混用任务')
  for (const change of [{title:'另一项修复'},{feedback:'检查另外一个问题'},{mergeCommit:current},
    {snapshotHash:'0'.repeat(64)},{executionId:randomUUID()}]) {
    assert.equal((await s.post(url,{...request,...change})).statusCode,409)
  }
  assert.equal((await s.post(url,{...request,confirm:false})).statusCode,400)
  const next = '/api/tasks/'+receipt.id
  const task = await s.get<Task>(next)
  assert.equal(task.status,'awaiting_approval')
  assert.deepEqual(task.workspaces,[])
  assert.equal(task.baseCommit,current)
  assert.ok(task.goal.includes(repair.feedback))
  assert.deepEqual(starts,[])
  // 项目已出现未提交内容。丢失回执的请求仍应取回原编号，新请求必须先核实当前版本。
  const note = await readFile(s.note())
  await writeFile(s.note(),'暂未提交的修改\n')
  await s.restart()
  const replay = await s.post(url,request)
  assert.equal(replay.statusCode,200,replay.body)
  assert.deepEqual(replay.json(),receipt)
  assert.equal((await s.post(url,{...request,requestId:randomUUID()})).statusCode,409)
  assert.equal((await s.get<{tasks:Task[]}>(tasks)).tasks.length,3)
  assert.equal(await readFile(s.note(),'utf8'),'暂未提交的修改\n')
  await writeFile(s.note(),note)
  const {appliedRepair:source} = await s.get<{appliedRepair:AppliedRepair}>(next+'/competition')
  assert.equal(source.applied,true)
  assert.equal(source.sourceTaskId,s.task.id)
  assert.equal(source.choice,'B')
  assert.equal(source.snapshotHash,s.target.snapshotHash)
  const {issues,before} = source.baseline
  assert.ok(before)
  assert.equal(before.length,issues.length)
  assert.deepEqual(Object.fromEntries(issues.map(({file,id},i)=>[file+'/'+id,before[i]])),{
    'counts.json/syntax':'fail', 'labels.json/syntax':'pass',
  })
  const approved = await s.post(next+'/approve')
  assert.equal(approved.statusCode,200,approved.body)
  const a = approved.json<Task>().workspaces.find(w=>w.slot==='A')!.path
  assert.equal(await readFile(counts(a),'utf8'),latest)
  assert.deepEqual(starts,[])
  const start = await s.post(next+'/pair',{mode:'solo',writer:s.binding,confirmWrite:true})
  assert.equal(start.statusCode,202,start.body)
  let run:PairRun
  do {
    await delay(50)
    run = (await s.get<{pair:PairRun}>(next+'/pair')).pair
  } while (pairActive(run.stage))
  assert.equal(run.stage,'written',run.error)
  const listed = await s.listed(task.id)
  assert.equal(listed.pairStage, 'written')
  assert.equal(listed.outcome, undefined, '单人修改完成不能沿用来源任务的采用记录')
  assert.equal(run.rounds.length,1)
  assert.deepEqual(starts,[latest])
  assert.equal(await readFile(counts(a),'utf8'),fixed)
  assert.equal(await readFile(labels(a),'utf8'),manual)
  assert.equal(await readFile(counts(s.project),'utf8'),latest)
  assert.equal(await s.head(),current)
  const [round] = run.rounds
  assert.deepEqual(round.files.map(file=>file.path),['counts.json'])
  const checked = await s.post(next+'/result-check',{mode:'pair',taskId:task.id,candidateId:run.id,
    executionId:run.id,snapshotHash:round.snapshotHash,slot:'A',confirm:true})
  assert.equal(checked.statusCode,200,checked.body)
  for (const report of [round.localReport,checked.json<{report:LocalReport}>().report]) {
    assert.equal(report?.slot,'A')
    assert.equal(report?.snapshotHash,round.snapshotHash)
    for (const file of ['counts.json','labels.json']) {
      assert.equal(report?.checks.find(c=>c.file===file && c.id==='syntax')?.status,'pass',
        '本轮没改的旧问题也要重新核对：'+file)
    }
  }
})

test('采用后两版修复分别复查，即使新 B 没有碰过坏文件，仍要如实报错',timeout,async t => {
  let a = ''
  const s = await setup(t,'competition',false,async (cwd,selected) => {
    if (!a && selected) await writeFile(join(cwd,'value.json'),'{"n":}')
    if (a) await writeFile(join(cwd,cwd === a ? 'value.json' : 'other.json'),'{"n":1}')
  })
  const adopted = await s.confirm(await s.preview())
  assert.equal(adopted.statusCode,200,adopted.body)
  const mergeCommit = adopted.json().receipt.mergeCommit
  const requestId = randomUUID()
  const created = await s.post(s.base+'/repair-applied',{...s.target,...repair,mergeCommit,requestId})
  assert.equal(created.statusCode,201,created.body)
  const id = created.json().id
  assert.deepEqual(created.json(),{id,requestId})
  const next = '/api/tasks/'+id
  const waiting = await s.get<{appliedRepair:AppliedRepair}>(next)
  assert.deepEqual(waiting.appliedRepair.baseline.before,['fail'])
  const approved = await s.post(next+'/approve')
  assert.equal(approved.statusCode,200,approved.body)
  a = approved.json<Task>().workspaces.find(w => w.slot === 'A')!.path
  const start = await s.post(next+'/competition',{confirmWrite:true})
  assert.equal(start.statusCode,202,start.body)
  while (!(await s.get<{competition:Competition}>(next+'/competition')).competition.finishedAt) await delay(80)
  await s.restart()
  const preview = await s.get<PreviewResponse>(next+'/preview')
  const status = (report:LocalReport) => report.checks.find(c => c.id === 'syntax' && c.file === 'value.json')?.status
  assert.deepEqual(preview.localReports?.map(r => [r.slot,status(r)]),[['A','pass'],['B','fail']])
  for (const {candidateId,executionId,slot,snapshotHash} of preview.items) {
    const result = await s.post(next+'/result-check',{mode:'competition',taskId:id,candidateId,executionId,slot,snapshotHash,confirm:true})
    assert.equal(result.statusCode,200,result.body)
    assert.equal(status(result.json().report),slot === 'A' ? 'pass' : 'fail')
  }
  assert.equal(await s.head(),mergeCommit)
  assert.equal(await readFile(join(s.project,'value.json'),'utf8'),'{"n":}')
  // 模拟用户决定先采用 B。下次打开修复时仍要记住 B 漏掉的问题。
  const {candidateId,executionId,snapshotHash} = preview.items.find(i => i.slot === 'B')!
  const target = {mode:'competition',taskId:id,candidateId,executionId,snapshotHash}
  const plan = await s.post(next+'/result-merge/preview',{...target,operation:'merge'})
  assert.equal(plan.statusCode,200,plan.body)
  const approval = plan.json().preview
  const used = await s.post(next+'/result-merge/confirm',{...target,operation:'merge',previewId:approval.id,
    expectedHead:approval.head,confirm:true})
  assert.equal(used.statusCode,200,used.body)
  const url = next+'/repair-applied'
  const request = {...target,...repair,mergeCommit:used.json().receipt.mergeCommit,requestId:randomUUID()}
  assert.equal((await s.post(url,{...request,requestId})).statusCode,409,'同一项目内不能用原编号修复另一个来源任务')
  const again = await s.post(url,request)
  assert.equal(again.statusCode,201,again.body)
  assert.deepEqual(again.json(),{id:again.json().id,requestId:request.requestId})
  const last = '/api/tasks/'+again.json().id
  const linked = await s.get<{appliedRepair:AppliedRepair}>(last)
  assert.equal(linked.appliedRepair.sourceTaskId,id)
  assert.deepEqual(linked.appliedRepair.baseline.before,['fail'])
  assert.equal(linked.appliedRepair.baseline.issues[0].file,'value.json')
  await writeFile(join(s.dataDir,'applied-repair-'+again.json().id+'.json'),'{}')
  assert.equal((await s.post(last+'/approve')).statusCode,409,'损坏的记录不能当成普通任务继续')
  assert.equal((await s.post(url,request)).statusCode,409,'损坏的修复记录不能用旧请求找回或另建任务')
  const tasks = await s.get<{tasks:Task[]}>('/api/projects/'+s.task.projectId+'/tasks')
  assert.equal(tasks.tasks.length,3)
})

test('已采用后修复拒绝错误的提交、分支、未提交修改和已撤销的版本', timeout, async t => {
  const s = await setup(t,'pair')
  const applied = await s.confirm(await s.preview())
  assert.equal(applied.statusCode,200,applied.body)
  const mergeCommit = applied.json().receipt.mergeCommit
  const requestId = randomUUID()
  const start = (extra:object={}) => s.post(s.base+'/repair-applied',{...s.target,...repair,mergeCommit,requestId,...extra})
  for (const invalid of [{confirm:false},{feedback:' '},{command:'run'},{requestId:undefined},{requestId:null},
    {requestId:'bad'},{requestId:'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'}]) {
    assert.equal((await start(invalid)).statusCode,400)
  }
  assert.equal((await start({mergeCommit:s.task.baseCommit})).statusCode,409)
  await s.git('switch','-c','other')
  assert.equal((await start()).statusCode,409)
  await s.git('switch','main')
  await writeFile(s.note(),'unfinished\n')
  assert.equal((await start()).statusCode,409)
  assert.equal(await readFile(s.note(),'utf8'),'unfinished\n')
  await writeFile(s.note(),'updated\n')
  const restored = await s.confirm(await s.preview('rollback'))
  assert.equal(restored.statusCode,200,restored.body)
  assert.equal(restored.json().receipt.status,'rolled_back')
  assert.equal((await start()).statusCode,409)
  const {tasks} = await s.get<{tasks:Task[]}>('/api/projects/'+s.task.projectId+'/tasks')
  assert.deepEqual(tasks.map(task=>task.id),[s.task.id])
  assert.equal(await s.tree(),s.baseTree)
})
