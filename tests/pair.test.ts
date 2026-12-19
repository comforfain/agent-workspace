import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, mkdtempDisposable, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createApp } from '../server/app.ts'
import type { AgentResult } from '../server/agents.ts'
import type { CompetitionFile } from '../server/competition-diff.ts'
import { nativeAgents } from '../server/native-adapters.ts'
import type { startCodexRun, startCodexWriteRun } from '../server/native.ts'
import { Store } from '../server/store.ts'
import type { Task } from '../server/task-store.ts'
import { resultVerdict } from '../web/result-verdict.ts'
import { loadComponent } from './render-component.ts'
import { canResumeReview, canResumeWriter, pairActive, pairModelRetry, pairSaveConflict, pairSaveIssue, type PairRun } from '../shared/pair.ts'
import { pairStore } from '../server/pair-store.ts'
import type { PreviewSource } from '../shared/preview.ts'
import type { ResultSummary } from '../shared/result-summary.ts'

const runtime = { name: 'fixture', installed: true, version: 'test' }
const writer = { agentId: 'codex', model: 'fixture-a', reasoningEffort: 'low' }
const reviewer = { ...writer, model: 'fixture-b' }
const approval = { writer, reviewer, confirmWrite: true, confirmReview: true, confirmRepair: true }
const solo = { mode: 'solo', writer, confirmWrite: true }
const pass = { verdict: 'pass', summary: '没有发现需要修复的问题。', findings: [] }
const changes = { verdict: 'changes', summary: '还需修改。',
  findings: [{ file: 'a.txt', problem: '缺少说明文字。', fix: '补充筛选条件的说明。' }] }
const timeout = { timeout: 60_000 }

type WriterDraft = {runId:string; snapshotHash:string; files:CompetitionFile[]}

function writerRequest(draft: WriterDraft, single = false) {
  return {runId:draft.runId, snapshotHash:draft.snapshotHash, writer, confirmWrite:true,
    ...(!single && {reviewer, confirmReview:true})}
}

function assertWriterHistory(resumed: PairRun, previous: PairRun, draft: WriterDraft) {
  assert.notEqual(resumed.id,previous.id)
  assert.equal(resumed.taskId,previous.taskId)
  assert.equal(resumed.mode,previous.mode)
  assert.deepEqual(resumed.followUp,previous.followUp)
  assert.deepEqual(resumed.rejectedAttempts,previous.rejectedAttempts)
  assert.deepEqual(resumed.reviewAttempts,previous.reviewAttempts)
  const attempt = resumed.writerAttempts?.at(-1)
  assert.ok(attempt)
  assert.equal(attempt.id,previous.id)
  assert.deepEqual(attempt.writer,previous.writer)
  assert.deepEqual(attempt.reviewer,previous.reviewer)
  assert.equal(attempt.stage,previous.stage)
  assert.equal(attempt.startedAt,previous.startedAt)
  assert.equal(attempt.finishedAt,previous.finishedAt)
  assert.equal(attempt.error,previous.error)
  assert.equal(attempt.snapshotHash,draft.snapshotHash)
  assert.equal(attempt.fileCount,draft.files.length)
  if (draft.files.length) assert.match(attempt.archiveHash ?? '',/^[0-9a-f]{64}$/)
  else assert.equal(attempt.archiveHash,undefined)
  return attempt
}

function reviewRequest(run: PairRun, selected = reviewer) {
  return {runId:run.id, snapshotHash:run.rounds.at(-1)!.snapshotHash, reviewer:selected, confirmReview:true}
}

function assertReviewHistory(resumed: PairRun, previous: PairRun) {
  assert.notEqual(resumed.id, previous.id)
  assert.equal(resumed.taskId, previous.taskId)
  assert.deepEqual(resumed.writer, previous.writer)
  assert.deepEqual(resumed.followUp, previous.followUp)
  assert.deepEqual(resumed.rejectedAttempts, previous.rejectedAttempts)
  assert.deepEqual(resumed.reviewAttempts, [...(previous.reviewAttempts ?? []), {
    id:previous.id, reviewer:previous.reviewer, stage:previous.stage, startedAt:previous.startedAt,
    finishedAt:previous.finishedAt, ...(previous.error && {error:previous.error}),
  }])
}

// 全部场景共用一个临时项目，每次由真实审批接口创建新的两份独立工作区。
let temp: Awaited<ReturnType<typeof mkdtempDisposable>>
let project: string
before(async () => {
  temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'pr-'))
  project = join(temp.path, 'p')
  await mkdir(project)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = (...args: string[]) => promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], { cwd: project, windowsHide: true, env: { ...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } })
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(join(project, 'a.txt'), 'baseline\n')
  await writeFile(join(project, 'base.css'), 'body { color: green }\n')
  await git('add', '--', 'a.txt', 'base.css')
  await git('commit', '-m', 'base')
})
after(async () => { await temp?.remove() })

type Write = Parameters<typeof startCodexWriteRun>[0]
type Read = Parameters<typeof startCodexRun>[0]

async function fixture(t: TestContext) {
  const dataDir = join(temp.path, 'd')
  const desktopRoot = join(temp.path, 'w')
  const dbPath = join(dataDir, 'workspace.sqlite')
  const calls: { mode: 'write' | 'read'; input: Write | Read; finish(text: string, result?: AgentResult): void }[] = []
  const start = (mode: 'write' | 'read', input: Write | Read) => {
    const {promise, resolve} = Promise.withResolvers<AgentResult>()
    calls.push({mode, input, finish(text, result) {
      input.onEvent({kind: 'assistant', text})
      resolve(result ?? {ok: true, cancelled: false})
    }})
    return { done: promise, cancel() { resolve({ok: false, cancelled: true}) } }
  }
  // 模拟重启也清空内存里的模型拒绝缓存，避免掩盖未核对历史记录的问题。
  const createAgents = () => nativeAgents({
    runtimes: { codex: runtime, antigravity: runtime },
    models: [writer, reviewer, {model:'replacement'}].map(agent => ({model: agent.model, efforts: ['low']})),
    startWrite: input => start('write', input), startRun: input => start('read', input),
  })
  let store = new Store(dbPath)
  const open = () => createApp({store, defaultProjectPath: project, agents:createAgents(), dataDir, desktopRoot})
  let app = await open()
  const close = async () => { await app.close(); store.close() }
  t.after(close)
  const restart = async () => { await close(); store = new Store(dbPath); app = await open() }
  const post = (url: string, payload: object = {}) => app.inject({method: 'POST', url, payload})
  const created = await post('/api/projects/' + store.listProjects()[0].id + '/tasks',
    {title: '文字修改', goal: '增加筛选说明', acceptance: '保留已有说明'})
  assert.equal(created.statusCode, 201, created.body)
  const base = '/api/tasks/' + created.json<Task>().id
  const url = base + '/pair'
  const prepared = await post(base + '/approve')
  assert.equal(prepared.statusCode, 200, prepared.body)
  const workspace = (slot: 'A' | 'B') => prepared.json<Task>().workspaces.find(item => item.slot === slot)!.path
  const current = async () => {
    const response = await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<{pair: PairRun | null}>().pair
  }
  const summary = async () => {
    const response = await app.inject(url + '?summary=1')
    assert.equal(response.statusCode, 200, response.body)
    return response.json().pair
  }
  const invalidSummary = () => app.inject(url + '?summary=0')
  const detail = async () => (await app.inject(base + '/competition')).json<{pair:PairRun}>().pair
  const run = async () => {
    const response = await post(url, approval)
    assert.equal(response.statusCode, 202, response.body)
    return response.json<{pair: PairRun}>().pair
  }
  let consumed = 0
  const next = async (mode: 'read' | 'write', model = (mode === 'write' ? writer : reviewer).model) => {
    while (!calls[consumed]) {
      const record = await current()
      assert.ok(pairActive(record?.stage), JSON.stringify(record))
      await delay(50)
    }
    const call = calls[consumed++]
    assert.equal(call.mode, mode)
    assert.equal(call.input.codexModel?.model, model)
    if (mode === 'write') assert.equal(call.input.cwd, workspace('A'))
    else {
      assert.equal((call.input as Read).nativeSessionId, null)
      assert.deepEqual(await readdir(call.input.cwd), [])
      assert.doesNotMatch(call.input.prompt, /private-write-summary/)
    }
    return call
  }
  const edit = async (text = 'draft') => {
    const call = await next('write')
    await writeFile(join(call.input.cwd, 'a.txt'), text + '\n')
    call.finish('private-write-summary')
    return call.input.prompt
  }
  const done = async () => {
    for (;;) {
      const record = await current()
      assert.ok(record)
      assert.equal(calls.length, consumed, '不应额外调用模型')
      if (!pairActive(record.stage)) {
        assert.ok(record.finishedAt)
        for (const path of [project, workspace('B')]) assert.equal(await readFile(join(path, 'a.txt'), 'utf8'), 'baseline\n')
        return record
      }
      await delay(50)
    }
  }
  const archive = (hash: string) => app.inject(url + '/archive/' + hash)
  const writerDraft = async (runId: string) => {
    const response = await post(url + '/writer-draft',{runId})
    assert.equal(response.statusCode,200,response.body)
    const {draft} = response.json<{draft:WriterDraft}>()
    assert.equal(draft.runId,runId)
    assert.match(draft.snapshotHash,/^[0-9a-f]{64}$/)
    return draft
  }
  const preview = (query = '') => app.inject(url + '/preview' + query)
  const supportsSummary = async () => (await app.inject('/api/state')).json().canSummarizeResult
  const stage = async () => (await app.inject(base)).json().pairStage
  return {base, url, workspace, post, current, detail, stage, summary, invalidSummary, run, next, edit, done, restart, calls, archive, writerDraft, preview, dataDir, supportsSummary}
}

for (const single of [true, false]) {
  test((single ? '单人' : '双人') + '结束时保存失败会停止轮询，恢复后仅补存同一轮结果', timeout, async t => {
    const {url, base, post, dataDir, edit, next, done, calls, stage, summary, current, detail, restart, archive} = await fixture(t)
    const request = single ? solo : approval
    const started = await post(url, request)
    assert.equal(started.statusCode, 202, started.body)
    const initial = started.json<{pair:PairRun}>().pair
    const dir = join(dataDir, 'pairs', initial.taskId)
    const path = join(dir, 'run.json')
    const write = fs.writeFileSync
    const rename = fs.renameSync
    let full = true
    // 分别模拟写到一半空间不足和完整写入后重命名失败，只影响本轮的最终记录。
    const writing = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
      const [file, content] = args
      if (single && full && typeof content === 'string' && content.includes(initial.taskId) && content.includes('"finishedAt"')) {
        write(file, content.slice(0, 10))
        throw Object.assign(new Error('模拟写入失败'), {code:'ENOSPC'})
      }
      return write(...args)
    })
    const renaming = t.mock.method(fs, 'renameSync', (from:fs.PathLike, to:fs.PathLike) => {
      if (!single && full && to === path && JSON.parse(fs.readFileSync(from, 'utf8')).finishedAt) {
        throw Object.assign(new Error('模拟重命名失败'), {code:'EPERM'})
      }
      rename(from, to)
    })
    syncBuiltinESMExports()
    t.after(() => { writing.mock.restore(); renaming.mock.restore(); syncBuiltinESMExports() })
    await edit()
    if (!single) (await next('read')).finish(JSON.stringify(pass))
    const blocked = await done()
    assert.equal(blocked.error, pairSaveIssue)
    assert.equal(blocked.savePending, true)
    assert.equal(blocked.saveConflict, undefined)
    assert.equal(blocked.id, initial.id)
    assert.equal(blocked.rounds.length, 1)
    assert.equal(await stage(), 'interrupted')
    assert.equal((await summary()).stage, 'interrupted')
    assert.deepEqual(await detail(), blocked)
    assert.equal(canResumeWriter(blocked) || canResumeReview(blocked) || pairModelRetry(blocked), false)
    assert.equal((await post(url, request)).statusCode, 409)
    assert.equal((await post(url + '/writer-draft', {runId:blocked.id})).statusCode, 409)
    assert.equal((await post(url + '/resume-review', reviewRequest(blocked))).statusCode, 409)
    const target = {mode:'pair', taskId:blocked.taskId, candidateId:blocked.id, executionId:blocked.id,
      snapshotHash:blocked.rounds[0].snapshotHash, operation:'merge'}
    assert.equal((await post(base + '/result-merge/preview', target)).statusCode, 409)
    assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), [])
    const saved = await readFile(path,'utf8')
    assert.equal(JSON.parse(saved).stage, single ? 'writing' : 'reviewing')
    full = false
    for (const changed of ['{', JSON.stringify({...JSON.parse(saved), startedAt:'2026-01-01T00:00:00.000Z'})]) {
      await writeFile(path, changed)
      const conflict = await current()
      assert.deepEqual(conflict, {...blocked, error:pairSaveConflict, saveConflict:true})
      assert.deepEqual(await detail(), conflict)
      assert.ok(conflict && !canResumeWriter(conflict) && !canResumeReview(conflict) && !pairModelRetry(conflict))
      assert.equal(await readFile(path,'utf8'), changed)
    }
    await writeFile(path, saved)
    const recovered = await detail()
    assert.equal(recovered.stage, single ? 'written' : 'passed')
    assert.equal(recovered.id, blocked.id)
    assert.equal(recovered.finishedAt, blocked.finishedAt)
    assert.deepEqual(recovered.rounds, blocked.rounds)
    assert.equal(recovered.savePending, undefined)
    assert.equal(recovered.saveConflict, undefined)
    assert.equal(recovered.error, undefined)
    assert.equal(await stage(), recovered.stage)
    assert.equal((await archive(recovered.rounds[0].archiveHash!)).statusCode, 200)
    assert.equal(calls.length, single ? 1 : 2)
    await restart()
    assert.deepEqual(await current(), recovered)
  })
}

test('双人进度只返回本轮动作和时间，不保存命令原文，晚到的操作不能混入修复和审查', timeout, async t => {
  const {run,next,detail,current,summary,done,dataDir} = await fixture(t)
  const initial = await run()
  assert.equal(initial.activity?.step,'writer')
  const first = await next('write')
  const command = (first.input as Write).onCommand!
  command({command:'Get-Content private-file',exitCode:0})
  command({command:'node --test private-test',exitCode:1})
  const progress = await detail()
  assert.equal(progress.activity?.count,2)
  assert.equal(progress.activity?.action,'运行测试')
  assert.equal(progress.activity?.runId,initial.id)
  assert.ok(Date.parse(progress.activity!.updatedAt) >= Date.parse(initial.startedAt))
  assert.doesNotMatch(JSON.stringify(progress),/private-file|private-test|node --test/)
  assert.deepEqual((await current())?.activity,progress.activity)
  assert.equal((await summary()).activity,undefined)
  assert.equal(pairStore(dataDir).get(initial.taskId,true)?.activity,undefined)
  first.input.onEvent({kind:'assistant',text:'private-intermediate'})
  const note = await detail()
  assert.equal(note.activity?.replied,true)
  assert.equal(note.activity?.action,undefined)
  assert.doesNotMatch(JSON.stringify(note),/private-intermediate/)
  await writeFile(join(first.input.cwd,'a.txt'),'first\n')
  first.finish('修改了说明')
  const b = await next('read')
  assert.equal((await detail()).activity?.step,'review')
  b.finish(JSON.stringify(changes))
  const repair = await next('write')
  command({command:'git diff',exitCode:0})
  const repairing = await detail()
  assert.equal(repairing.activity?.stage,'repairing')
  assert.equal(repairing.activity?.count,0)
  assert.equal(repairing.activity?.action,undefined)
  await writeFile(join(repair.input.cwd,'a.txt'),'fixed\n')
  repair.finish('修复了说明')
  const last = await next('read')
  assert.equal((await detail()).activity?.stage,'rechecking')
  last.finish(JSON.stringify(pass))
  const complete = await done()
  assert.equal(complete.stage,'passed')
  assert.equal(complete.activity,undefined)
  assert.equal((await detail()).activity,undefined)
  assert.doesNotMatch(await readFile(join(dataDir,'pairs',initial.taskId,'run.json'),'utf8'),/private-file|private-test|private-intermediate|"activity"/)
})

test('单人执行中收到未知操作只计数，停止后没有活动信息', timeout, async t => {
  const {post,url,next,detail,done} = await fixture(t)
  const start = await post(url,solo)
  assert.equal(start.statusCode,202)
  const first = await next('write')
  const command = (first.input as Write).onCommand!
  command({command:'unknown private-file',exitCode:0})
  const running = await detail()
  assert.equal(running.activity?.count,1)
  assert.equal(running.activity?.action,undefined)
  assert.doesNotMatch(JSON.stringify(running),/private-file/)
  const stop = await post(url + '/cancel',{runId:running.id})
  assert.equal(stop.statusCode,200)
  assert.equal(stop.json().pair.activity,undefined)
  command({command:'git diff',exitCode:0})
  assert.equal((await done()).activity,undefined)
})

for (const single of [true,false]) test((single?'单人':'双人') + '改好后只按确认总结本版，核对前后文件，原审查和原项目不变', timeout,async t=>{
  const {base,url,post,current,next,edit,done,run,calls,workspace,supportsSummary} = await fixture(t)
  assert.equal(await supportsSummary(),true)
  if (single) assert.equal((await post(url,solo)).statusCode,202)
  else await run()
  await edit('现在支持按状态筛选')
  if (!single) (await next('read')).finish(JSON.stringify(pass))
  const record = await done()
  assert.equal(record.stage,single?'written':'passed')
  const count = single ? 1 : 2
  const target = {taskId:record.taskId,candidateId:record.id,executionId:record.id,mode:'pair',
    snapshotHash:record.rounds[0].snapshotHash}
  const route = base + '/result-summary'
  const body = {targets:[target],confirm:true}
  for (const invalid of [{targets:[target]}, {...body,confirm:false},{...body,model:'other'},
    {...body,targets:[{...target,prompt:'override'}]}, {...body,targets:[target,target]}]) {
    assert.equal((await post(route,invalid)).statusCode,400)
  }
  assert.equal((await post(route,{...body,targets:[{...target,snapshotHash:'0'.repeat(64)}]})).statusCode,409)
  assert.equal(calls.length,count)
  const answer = {items:[{slot:'A',change:'列表里可以按状态筛选。',risk:'还有空列表要试。',tryIt:'选一个没有任务的状态。'}],
    choice:null,reason:'先试试能不能清空筛选。'}
  async function ask(index:number) {
    const response = post(route,body).then(value=>value)
    await Promise.race([response,(async()=>{
      for(let i=0;i<300 && !calls[index];i++)await delay(25)
    })()])
    const call = calls[index]
    if(!call) assert.fail('总结没有进入只读助手，响应为 '+(await response).body)
    assert.equal(call.mode,'read')
    assert.deepEqual(await readdir(call.input.cwd),[])
    assert.equal((call.input as Read).nativeSessionId,null)
    assert.doesNotMatch(call.input.prompt,/private-write-summary|previous-session|workspace\.sqlite/)
    assert.ok(!call.input.prompt.includes(project))
    assert.match(call.input.prompt,/增加筛选说明/)
    assert.match(call.input.prompt,/现在支持按状态筛选/)
    assert.equal(call.input.prompt.includes(pass.summary),!single)
    return {response,call}
  }
  const first = await ask(count)
  first.call.finish(JSON.stringify(answer))
  const response = await first.response
  assert.equal(response.statusCode,200,response.body)
  const result = response.json<ResultSummary>()
  assert.deepEqual(result,{...answer,targets:[target],model:null})
  assert.deepEqual(await current(),record)
  assert.equal(await readFile(join(project,'a.txt'),'utf8'),'baseline\n')
  if (single) {
    const late = await ask(count+1)
    await writeFile(join(workspace('A'),'a.txt'),'手工编辑\n')
    late.call.finish(JSON.stringify(answer))
    assert.equal((await late.response).statusCode,409)
    assert.equal((await post(route,body)).statusCode,409)
    assert.equal(calls.length,count+2)
  } else {
    const second = await ask(count+1)
    second.call.input.onEvent({kind:'tool',text:'模拟越权操作'})
    assert.ok((await second.response).statusCode>=400)
    assert.equal(calls.length,count+2)
    assert.deepEqual(await current(),record)
  }
})

const rejected = (model: string) => ({ok:false, cancelled:false, error:JSON.stringify({
  type:'error', status:400, error:{type:'invalid_request_error', code:'model_not_found',
    message:"The '" + model + "' model is not supported when using Codex with a ChatGPT account.",
    subreason:'model_not_in_accessible_catalog'},
})})

test('快速开始只接受尚无补充说明的新任务，另一个窗口追加说明后不发给助手', timeout, async t => {
  const {base, url, post, current, calls} = await fixture(t)
  for (const expectedHandoffRevision of [false, null, '0', 1]) {
    assert.equal((await post(url, {...approval, expectedHandoffRevision})).statusCode, 400)
  }
  const note = await post(base + '/handoffs', {target:'A', text:'额外说明', expectedRevision:0})
  assert.equal(note.statusCode, 200, note.body)
  for (const body of [approval, solo]) {
    assert.equal((await post(url, {...body, expectedHandoffRevision:0})).statusCode, 409)
  }
  assert.equal(await current(), null)
  assert.equal(calls.length, 0)
})

test('单人修改只接受一次明确写入授权，禁止夹带审查、修复或续改，取消只停止本次执行', timeout, async t => {
  const {url, post, current, next, done, calls} = await fixture(t)
  for (const body of [{mode:'solo', writer}, {mode:'solo', confirmWrite:true}, {writer, confirmWrite:true},
    {...solo, confirmWrite:false}, {...solo, mode:'other'}, {...solo, seedHash:'a'.repeat(64)},
    {...solo, reviewer}, {...solo, confirmReview:false}, {...solo, confirmRepair:true}, {...solo, ...approval},
    {...solo, writer:{...writer, model:'missing'}}]) {
    assert.equal((await post(url, body)).statusCode, 400)
  }
  assert.equal(await current(), null)
  assert.equal(calls.length, 0)
  const started = await post(url, {...solo, expectedHandoffRevision:0})
  assert.equal(started.statusCode, 202, started.body)
  const {pair} = started.json<{pair: PairRun}>()
  assert.equal(pair.mode, 'solo')
  assert.equal(pair.reviewer, null)
  await next('write')
  assert.equal((await post(url, approval)).statusCode, 409)
  assert.equal((await post(url + '/cancel', {runId:pair.taskId})).statusCode, 409)
  assert.equal((await post(url + '/cancel', {runId:pair.id})).statusCode, 200)
  const stopped = await done()
  assert.equal(stopped.stage, 'cancelled')
  assert.deepEqual(stopped.rounds, [])
  assert.equal(calls.length, 1)
})

test('单人修改只调用 A 一次，重启后可按同一快照预览、下载和验收，不伪造 B 的结论', timeout, async t => {
  const {url, base, post, current, next, done, calls, summary, restart, preview, archive, workspace} = await fixture(t)
  const started = await post(url, solo)
  assert.equal(started.statusCode, 202, started.body)
  const call = await next('write')
  const html = '<h1>筛选说明</h1>'
  await writeFile(join(call.input.cwd, 'a.txt'), 'updated\n')
  await writeFile(join(call.input.cwd, 'index.html'), html)
  call.finish('已更新说明')
  const result = await done()
  assert.equal(result.mode, 'solo')
  assert.equal(result.stage, 'written', result.error)
  assert.equal(result.reviewer, null)
  assert.equal(result.rounds.length, 1)
  const [round] = result.rounds
  assert.equal(round.review, undefined)
  assert.match(round.snapshotHash, /^[0-9a-f]{64}$/)
  assert.equal(round.localReport?.slot, 'A')
  assert.equal(round.localReport?.snapshotHash, round.snapshotHash)
  assert.ok(round.localReport?.checks.length)
  assert.ok(round.archiveHash)
  await restart()
  assert.deepEqual(await current(), result)
  assert.equal((await summary()).stage, 'written')
  assert.equal((await post(url + '/resume-review',reviewRequest(result))).statusCode,409)
  const page = await preview()
  assert.equal(page.statusCode, 200, page.body)
  const {item} = page.json<{item: PreviewSource}>()
  assert.equal(item.html, html)
  assert.equal(item.snapshotHash, round.snapshotHash)
  const zip = await archive(round.archiveHash)
  assert.equal(zip.statusCode, 200)
  assert.equal(createHash('sha256').update(zip.rawPayload).digest('hex'), round.archiveHash)
  const target = {mode:'pair', taskId:result.taskId, candidateId:result.id, executionId:result.id,
    slot:'A', snapshotHash:round.snapshotHash, confirm:true}
  const checked = await post(base + '/result-check', target)
  assert.equal(checked.statusCode, 200, checked.body)
  assert.equal(checked.json().report.snapshotHash, round.snapshotHash)
  assert.equal((await post(url, solo)).statusCode, 409)
  assert.equal((await post(base + '/competition', {confirmWrite:true})).statusCode, 409)
  await writeFile(join(workspace('A'), 'index.html'), '<p>手工修改</p>')
  assert.equal((await preview()).statusCode, 409)
  assert.equal((await post(base + '/result-check', target)).statusCode, 409)
  for (const root of [project, workspace('B')]) assert.ok(!(await readdir(root)).includes('index.html'))
  assert.equal(calls.length, 1)
})

test('单人任务换模型必须保留原模式，本机检查失败也不自动修复或追加审查', timeout, async t => {
  const {url, post, next, done, calls, restart} = await fixture(t)
  assert.equal((await post(url, solo)).statusCode, 202)
  const first = await next('write')
  first.finish('', rejected(writer.model))
  const failed = await done()
  assert.ok(pairModelRetry(failed))
  await restart()
  const retry = {retryRunId:failed.id, writer:{...writer, model:'replacement'}}
  assert.equal((await post(url, {...approval, ...retry})).statusCode, 409)
  assert.equal((await post(url, {...solo, retryRunId:failed.id})).statusCode, 409)
  assert.equal(calls.length, 1)
  const restarted = await post(url, {...solo, ...retry})
  assert.equal(restarted.statusCode, 202, restarted.body)
  const second = await next('write','replacement')
  await writeFile(join(second.input.cwd, 'settings.json'), '{"theme":}')
  second.finish('已修改')
  const result = await done()
  assert.equal(result.stage, 'written', result.error)
  assert.equal(result.mode, 'solo')
  assert.equal(result.rejectedAttempts?.[0].id, failed.id)
  assert.equal(result.rounds.length, 1)
  assert.equal(result.rounds[0].review, undefined)
  assert.ok(result.rounds[0].localReport?.checks.some(check => check.id === 'syntax' && check.status === 'fail'))
  assert.equal(calls.length, 2)
})

test('账号拒绝 A 后可明确换模型重开，核对授权和执行编号，保留失败记录，重复提交只调用一次', timeout, async t => {
  const {url, post, run, next, done, restart, calls, dataDir, summary, invalidSummary} = await fixture(t)
  assert.equal(await summary(), null)
  const initial = await run()
  const first = await next('write')
  assert.deepEqual(await summary(), {id:initial.id, taskId:initial.taskId, stage:'writing', attempt:0})
  first.finish('', rejected(writer.model))
  const failed = await done()
  assert.ok(pairModelRetry(failed))
  assert.deepEqual(await summary(), {id:initial.id, taskId:initial.taskId, stage:'failed', attempt:0, finishedAt:failed.finishedAt})
  assert.equal((await invalidSummary()).statusCode, 400)
  assert.equal(calls.length, 1)
  const retry = {...approval, retryRunId:initial.id, writer:{...writer, model:'replacement'}}
  await restart()
  assert.equal((await post(url, {...retry, expectedHandoffRevision:0})).statusCode, 409)
  assert.equal((await post(url, {...retry, confirmRepair:false})).statusCode, 400)
  assert.equal((await post(url, {...solo, retryRunId:initial.id, writer:retry.writer})).statusCode, 409)
  for (const body of [approval, {...retry,retryRunId:'old'}, {...retry,retryRunId:undefined},
    {...retry, reviewer:writer}, {...retry, writer}]) assert.equal((await post(url, body)).statusCode, 409)
  assert.equal(calls.length, 1)
  const attempts = await Promise.all([post(url, retry), post(url, retry)])
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [202,409])
  const second = await next('write','replacement')
  assert.equal(second.input.prompt, first.input.prompt)
  await writeFile(join(second.input.cwd, 'a.txt'), 'fixed\n')
  second.finish('已修改')
  const review = await next('read')
  review.finish(JSON.stringify(pass))
  const result = await done()
  assert.equal(result.stage,'passed')
  assert.notEqual(result.id,initial.id)
  assert.deepEqual(await summary(), {id:result.id, taskId:result.taskId, stage:'passed', attempt:1, finishedAt:result.finishedAt})
  assert.equal(result.rejectedAttempts?.length,1)
  assert.equal(result.rejectedAttempts?.[0].id,initial.id)
  assert.equal(result.rejectedAttempts?.[0].error,failed.error)
  assert.equal((await post(url, retry)).statusCode,409)
  const recent = pairStore(dataDir).recentRefusals(0)
  assert.equal(recent.find(item => item.id === initial.id)?.writer.model,writer.model)
  assert.equal(calls.length,3)
})

test('账号拒绝后，副本出现手工改动则换模型也不写入', timeout, async t => {
  const {url, post, run, next, done, calls, workspace, current} = await fixture(t)
  const initial = await run()
  const first = await next('write')
  first.finish('', rejected(writer.model))
  await done()
  const file = join(workspace('A'),'a.txt')
  await writeFile(file,'keep my edit')
  const result = await post(url,{...approval,retryRunId:initial.id,writer:{...writer,model:'replacement'}})
  assert.equal(result.statusCode,409)
  assert.equal((await current())?.id,initial.id)
  assert.equal(await readFile(file,'utf8'),'keep my edit')
  assert.equal(calls.length,1)
})

test('单人接着修改前核对最新草稿，重复确认只启动一次，重启后仍能下载续改前的文件', timeout, async t => {
  const {url,post,next,restart,done,writerDraft,current,summary,archive,calls} = await fixture(t)
  assert.equal((await post(url,solo)).statusCode,202)
  const initial = await next('write')
  const file = join(initial.input.cwd,'a.txt')
  await writeFile(file,'unfinished\n')
  await restart()
  const previous = await done()
  assert.equal(previous.stage,'interrupted')
  assert.deepEqual(previous.rounds,[])
  const route = url + '/resume-writer'
  const preview = url + '/writer-draft'
  assert.equal((await post(preview,{runId:previous.id,writer})).statusCode,400)
  assert.equal((await post(preview,{runId:previous.taskId})).statusCode,409)
  const first = await writerDraft(previous.id)
  assert.deepEqual(first.files.map(f => [f.path,f.status]),[['a.txt','modified']])
  assert.match(first.files[0].patch,/unfinished/)
  const request = writerRequest(first,true)
  for (const extra of [{confirmWrite:undefined},{confirmWrite:false},{writer:undefined},{reviewer},
    {confirmReview:true},{confirmRepair:true},{prompt:'覆盖任务'},{files:first.files}]) {
    assert.equal((await post(route,{...request,...extra})).statusCode,400)
  }
  assert.equal((await post(route,{...request,runId:previous.taskId})).statusCode,409)
  // 文件名未变，只有内容变了。必须重新查看这一份，不能沿用上次确认的版本。
  await writeFile(file,'manual edit after preview\n')
  assert.equal((await post(route,request)).statusCode,409)
  assert.equal(await readFile(file,'utf8'),'manual edit after preview\n')
  const latest = await writerDraft(previous.id)
  assert.notEqual(latest.snapshotHash,first.snapshotHash)
  assert.deepEqual(await current(),previous)
  assert.equal(calls.length,1)
  const approved = {...writerRequest(latest,true),writer:{...writer,model:'replacement'}}
  const attempts = await Promise.all([post(route,approved),post(route,approved)])
  assert.deepEqual(attempts.map(r => r.statusCode).sort(),[202,409])
  const {pair} = attempts.find(r => r.statusCode === 202)!.json<{pair:PairRun}>()
  const saved = assertWriterHistory(pair,previous,latest)
  assert.deepEqual(pair.writer,approved.writer)
  assert.equal(pair.reviewer,null)
  assert.equal((await summary()).attempt,1)
  const resumed = await next('write','replacement')
  assert.equal(await readFile(file,'utf8'),'manual edit after preview\n')
  assert.equal((await post(url + '/cancel',{runId:previous.id})).statusCode,409)
  await writeFile(file,'completed\n')
  resumed.finish('完成说明')
  const result = await done()
  assert.equal(result.id,pair.id)
  assert.equal(result.stage,'written',result.error)
  assert.equal(result.rounds.length,1)
  assert.equal(result.rounds[0].review,undefined)
  assert.notEqual(result.rounds[0].snapshotHash,latest.snapshotHash)
  assert.match(result.rounds[0].files[0].patch,/completed/)
  assert.deepEqual(result.writerAttempts,[saved])
  await restart()
  assert.deepEqual(await current(),result)
  const zip = await archive(saved.archiveHash!)
  assert.equal(zip.statusCode,200)
  assert.equal(createHash('sha256').update(zip.rawPayload).digest('hex'),saved.archiveHash)
  assert.ok(zip.rawPayload.includes('manual edit after preview\n'))
  assert.ok(!zip.rawPayload.includes('completed\n'))
  assert.equal((await post(route,approved)).statusCode,409)
  assert.deepEqual(calls.map(c => c.mode),['write','write'])
})

test('双人接着修改可以从空草稿开始，需单独确认 B 检查，发现问题也不自动再改', timeout, async t => {
  const {url,post,run,next,edit,done,writerDraft,calls} = await fixture(t)
  const initial = await run()
  await next('write')
  assert.equal((await post(url + '/cancel',{runId:initial.id})).statusCode,200)
  const previous = await done()
  assert.equal(previous.stage,'cancelled')
  const draft = await writerDraft(previous.id)
  assert.deepEqual(draft.files,[])
  const route = url + '/resume-writer'
  const request = writerRequest(draft)
  for (const extra of [{confirmWrite:false},{reviewer:undefined},{confirmReview:undefined},{confirmReview:false},
    {confirmRepair:true},{mode:'solo'},{seedHash:draft.snapshotHash}]) {
    assert.equal((await post(route,{...request,...extra})).statusCode,400)
  }
  assert.equal(calls.length,1)
  const response = await post(route,request)
  assert.equal(response.statusCode,202,response.body)
  const {pair} = response.json<{pair:PairRun}>()
  const saved = assertWriterHistory(pair,previous,draft)
  await edit('new draft')
  const review = await next('read')
  assert.match(review.input.prompt,/new draft/)
  review.finish(JSON.stringify(changes))
  const result = await done()
  assert.equal(result.stage,'attention',result.error)
  assert.deepEqual(result.rounds.map(round => round.review),[changes])
  assert.deepEqual(result.writerAttempts,[saved])
  assert.deepEqual(calls.map(c => c.mode),['write','write','read'])
})

test('修复中断后接着修改保留首轮意见和修复草稿，随后 B 未完成只能补审', timeout, async t => {
  const {url,post,run,next,edit,done,writerDraft,current,calls,archive} = await fixture(t)
  await run()
  await edit('first version')
  const first = await next('read')
  first.finish(JSON.stringify(changes))
  const repair = await next('write')
  const file = join(repair.input.cwd,'a.txt')
  await writeFile(file,'partial repair\n')
  repair.finish('',{ok:false,cancelled:false,error:'模拟修改中断'})
  const previous = await done()
  assert.equal(previous.stage,'failed')
  assert.deepEqual(previous.rounds.map(round => round.review),[changes])
  assert.equal((await post(url + '/resume-review',reviewRequest(previous))).statusCode,409)
  const draft = await writerDraft(previous.id)
  assert.match(draft.files[0].patch,/partial repair/)
  assert.notEqual(draft.snapshotHash,previous.rounds[0].snapshotHash)
  const route = url + '/resume-writer'
  const request = writerRequest(draft)
  assert.equal((await post(route,{...request,snapshotHash:previous.rounds[0].snapshotHash})).statusCode,409)
  const response = await post(route,request)
  assert.equal(response.statusCode,202,response.body)
  const {pair} = response.json<{pair:PairRun}>()
  const saved = assertWriterHistory(pair,previous,draft)
  assert.deepEqual(pair.rounds,previous.rounds)
  const resumed = await next('write')
  assert.equal(await readFile(file,'utf8'),'partial repair\n')
  assert.match(resumed.input.prompt,/补充筛选条件的说明/)
  await writeFile(file,'completed repair\n')
  resumed.finish('已补充说明')
  const review = await next('read')
  assert.match(review.input.prompt,/completed repair/)
  review.finish('无效的检查结果')
  const failed = await done()
  assert.equal(failed.stage,'failed')
  assert.deepEqual(failed.rounds[0],previous.rounds[0])
  assert.equal(failed.rounds.length,2)
  assert.equal(failed.rounds[1].review,undefined)
  assert.deepEqual(failed.writerAttempts,[saved])
  assert.ok((await archive(saved.archiveHash!)).rawPayload.includes('partial repair\n'))
  assert.equal((await post(url + '/writer-draft',{runId:failed.id})).statusCode,409)
  assert.equal((await post(route,{...request,runId:failed.id,snapshotHash:failed.rounds[1].snapshotHash})).statusCode,409)
  assert.deepEqual(await current(),failed)
  assert.deepEqual(calls.map(c => c.mode),['write','read','write','write','read'])
})

test('B 的账号被拒后，重启换模型只补一次检查，B 提了问题也不再调用 A', timeout, async t => {
  const {url, post, run, edit, next, done, calls, restart, current, summary} = await fixture(t)
  const initial = await run()
  await edit()
  const review = await next('read')
  review.finish('',rejected(reviewer.model))
  const result = await done()
  assert.equal(result.stage,'failed')
  assert.equal(result.rounds.length,1)
  assert.match(result.error!,/fixture-b/)
  assert.ok(!pairModelRetry(result))
  assert.equal((await post(url,{...approval,retryRunId:initial.id,reviewer:writer})).statusCode,409)
  await restart()
  const route = url + '/resume-review'
  assert.equal((await post(route,reviewRequest(result))).statusCode,409)
  assert.deepEqual(await current(),result)
  assert.equal(calls.length,2)
  const replacement = {...reviewer,model:'replacement'}
  const response = await post(route,reviewRequest(result,replacement))
  assert.equal(response.statusCode,202,response.body)
  const {pair} = response.json<{pair:PairRun}>()
  assertReviewHistory(pair,result)
  assert.equal(pair.stage,'reviewing')
  assert.equal(pair.finishedAt,undefined)
  assert.equal(pair.error,undefined)
  assert.deepEqual(pair.reviewer,replacement)
  assert.deepEqual(pair.rounds,result.rounds)
  assert.deepEqual(await summary(),{id:pair.id,taskId:pair.taskId,stage:'reviewing',attempt:1})
  const resumed = await next('read','replacement')
  assert.equal(resumed.input.prompt,review.input.prompt)
  resumed.finish(JSON.stringify(changes))
  const final = await done()
  assert.equal(final.stage,'attention',final.error)
  assertReviewHistory(final,result)
  assert.deepEqual(final.rounds,[{...result.rounds[0],review:changes}])
  assert.deepEqual(calls.map(call => call.mode),['write','read','read'])
  assert.equal((await post(route,reviewRequest(final,replacement))).statusCode,409)
  assert.deepEqual(await current(),final)
  assert.equal(calls.length,3)
})

test('双人协作先核对全部授权和模型，拒绝重复启动、竞赛和交接，首次通过可重启查阅', timeout, async t => {
  const {base, url, post, current, next, edit, done, restart, calls, preview} = await fixture(t)
  assert.equal(await current(), null)
  for (const key of ['confirmWrite', 'confirmReview', 'confirmRepair']) {
    const body: Record<string, unknown> = {...approval}
    delete body[key]
    assert.equal((await post(url, body)).statusCode, 400)
  }
  assert.equal((await post(url, {...approval, reviewer: {...reviewer, model: 'missing'}})).statusCode, 400)
  assert.equal(calls.length, 0)
  assert.equal(await current(), null)
  const firstStart = {...approval, expectedHandoffRevision:0}
  const both = await Promise.all([post(url, firstStart), post(url, firstStart)])
  assert.deepEqual(both.map(response => response.statusCode).sort(), [202, 409])
  assert.equal((await post(base + '/competition', {confirmWrite: true})).statusCode, 409)
  assert.equal((await post(base + '/handoffs', {target: 'both', text: '新要求', expectedRevision: 0})).statusCode, 409)
  await edit()
  const review = await next('read')
  assert.match(review.input.prompt, /baseline/)
  assert.match(review.input.prompt, /draft/)
  review.finish(JSON.stringify(pass))
  const result = await done()
  assert.equal(result.stage, 'passed', result.error)
  assert.deepEqual(result.rounds.map(r => r.review), [pass])
  assert.match(result.rounds[0].snapshotHash, /^[0-9a-f]{64}$/)
  await restart()
  assert.deepEqual(await current(), result)
  assert.equal((await preview()).statusCode, 409, '纯文本改动没有静态网页')
  assert.equal((await post(url, approval)).statusCode, 409)
  assert.equal((await post(base + '/competition', {confirmWrite: true})).statusCode, 409)
  assert.equal(calls.length, 2)
})

test('双人协作只读预览仅展示最新一轮核对过的网页和基准样式，副本变化后拒绝打开', timeout, async t => {
  const {run, next, edit, done, workspace, calls, preview, restart} = await fixture(t)
  assert.equal((await preview()).statusCode, 409)
  assert.equal((await preview('?path=index.html')).statusCode, 400)
  const file = join(workspace('A'), 'index.html')
  const html = '<link rel="stylesheet" href="base.css"><h1>已修复</h1>'
  await run()
  await writeFile(file, '<h1>初版</h1>')
  await edit()
  const first = await next('read')
  assert.equal((await preview()).statusCode, 409, '审查期间不能提前预览')
  first.finish(JSON.stringify(changes))
  const repair = await next('write')
  await writeFile(file, html)
  repair.finish('修改完成')
  const last = await next('read')
  last.finish(JSON.stringify(pass))
  const result = await done()
  assert.equal(result.stage, 'passed', result.error)
  assert.equal(result.rounds.length, 2)
  await restart()
  const response = await preview()
  assert.equal(response.statusCode, 200, response.body)
  const {item} = response.json<{item: PreviewSource}>()
  assert.deepEqual(item, {candidateId: result.id, executionId: result.id, slot: 'A', snapshotHash: result.rounds[1].snapshotHash,
    entry: 'index.html', html, styles: {'base.css': 'body { color: green }\n'}, images: {}})
  await writeFile(file, '<h1>外部修改</h1>')
  const stale = await preview()
  assert.equal(stale.statusCode, 409)
  assert.doesNotMatch(stale.body, /外部修改/)
  await writeFile(file, html)
  assert.equal((await preview()).statusCode, 200, '核验失败后释放预览锁')
  assert.equal(calls.length, 4)
})

for (const repaired of [true, false]) {
  test('B 没看出问题时也会按本机报告修一次，再测' + (repaired ? '通过' : '仍失败'), timeout, async t => {
    const {run, next, done, calls, restart, current, post} = await fixture(t)
    await run()
    const first = await next('write')
    const path = join(first.input.cwd, 'settings.json')
    await writeFile(path, '{"theme":}')
    first.finish('done')
    ;(await next('read')).finish(JSON.stringify(pass))
    const fix = await next('write')
    assert.match(fix.input.prompt, /settings\.json/)
    assert.match(fix.input.prompt, /语法|格式/)
    assert.doesNotMatch(fix.input.prompt, /"theme"/)
    await writeFile(path, repaired ? '{"theme":"light"}' : '{"theme":"light",}')
    fix.finish('done')
    ;(await next('read')).finish(JSON.stringify(pass))
    const result = await done()
    assert.equal(calls.length,4)
    assert.equal(result.stage, repaired ? 'passed' : 'attention')
    assert.deepEqual(result.rounds.map(r => r.localReport?.checks.find(c => c.id === 'syntax')?.status),
      ['fail', repaired ? 'pass' : 'fail'])
    for (const r of result.rounds) assert.equal(r.localReport?.snapshotHash, r.snapshotHash)
    await restart()
    assert.deepEqual(await current(), result)
    // 走前端实际发出的验收请求和 Fastify 路由。即使 B 给了好评，复查也必须能报告文件错误。
    const {checkResult} = await loadComponent<typeof import('../web/result-review.tsx')>('web/result-review.tsx')
    const snapshotHash = result.rounds.at(-1)!.snapshotHash
    const target = {mode:'pair' as const,taskId:result.taskId,candidateId:result.id,executionId:result.id,snapshotHash}
    const fresh = await checkResult({slot:'A',target},new AbortController().signal,async (path, body) => {
      const response = await post('/api' + path, body as object)
      assert.equal(response.statusCode, 200, response.body)
      return response.json()
    })
    const verdict = resultVerdict({slot:'A',hash:snapshotHash,review:'pass',local:fresh.report,inventory:fresh.testInventory})
    assert.equal(verdict.tone, repaired ? 'neutral' : 'warn')
    assert.match(verdict.headline, repaired ? /文件检查通过/ : /没通过/)
    assert.equal(calls.length,4)
    assert.deepEqual(await current(),result)
  })
}

for (const verdict of [pass, changes]) {
  test('双人协作仅修复一次，独立复审结论为 ' + verdict.verdict, timeout, async t => {
    const {run, edit, next, done, archive} = await fixture(t)
    await run()
    await edit()
    const first = await next('read')
    first.finish(JSON.stringify(changes))
    assert.match(await edit('repaired'), /补充筛选条件的说明/)
    const second = await next('read')
    assert.notEqual(second.input.cwd, first.input.cwd)
    assert.match(second.input.prompt, /repaired/)
    second.finish(JSON.stringify(verdict))
    const result = await done()
    assert.equal(result.stage, verdict === pass ? 'passed' : 'attention', result.error)
    assert.deepEqual(result.rounds.map(r => r.review), [changes, verdict])
    assert.notEqual(result.rounds[0].snapshotHash, result.rounds[1].snapshotHash)
    assert.match(result.rounds[0].files[0].patch, /draft/)
    assert.match(result.rounds[1].files[0].patch, /repaired/)
    // 修复后仍能下载初版，下载不能随当前工作区内容漂移。
    for (const [index, round] of result.rounds.entries()) {
      assert.ok(round.archiveHash)
      const response = await archive(round.archiveHash)
      assert.equal(response.statusCode, 200)
      assert.equal(createHash('sha256').update(response.rawPayload).digest('hex'), round.archiveHash)
      assert.ok(response.rawPayload.includes(index === 0 ? 'draft\n' : 'repaired\n'))
    }
    assert.equal((await archive('0'.repeat(64))).statusCode, 404)
  })
}

test('复审中断后重启，只把修复版交给 B，原意见保留，检查通过后不可再次补审', timeout, async t => {
  const {base,url,post,run,edit,next,restart,done,summary,calls,current} = await fixture(t)
  await run()
  await edit('first draft')
  const first = await next('read')
  first.finish(JSON.stringify(changes))
  await edit('repaired')
  const second = await next('read')
  await restart()
  const previous = await done()
  assert.equal(previous.stage,'interrupted',previous.error)
  assert.deepEqual(previous.rounds.map(round => round.review),[changes,undefined])
  const route = url + '/resume-review'
  const request = reviewRequest(previous)
  assert.equal((await post(route,{...request,snapshotHash:previous.rounds[0].snapshotHash})).statusCode,409)
  assert.equal(calls.length,4)
  const response = await post(route,request)
  assert.equal(response.statusCode,202,response.body)
  const {pair} = response.json<{pair:PairRun}>()
  assertReviewHistory(pair,previous)
  assert.equal(pair.stage,'rechecking')
  assert.deepEqual(pair.rounds,previous.rounds)
  const review = await next('read')
  assert.equal(review.input.prompt,second.input.prompt)
  assert.match(review.input.prompt,/repaired/)
  assert.doesNotMatch(review.input.prompt,/first draft/)
  review.finish(JSON.stringify(pass))
  const final = await done()
  assert.equal(final.id,pair.id)
  assert.equal(final.stage,'passed',final.error)
  assertReviewHistory(final,previous)
  assert.deepEqual(final.rounds,[previous.rounds[0],{...previous.rounds[1],review:pass}])
  assert.deepEqual(await summary(),{id:pair.id,taskId:pair.taskId,stage:'passed',attempt:1,finishedAt:final.finishedAt})
  assert.equal((await post(route,reviewRequest(final))).statusCode,409)
  const target = {mode:'pair',taskId:final.taskId,slot:'A',snapshotHash:request.snapshotHash,confirm:true}
  for (const id of [previous.id,final.id]) {
    const result = await post(base + '/result-check',{...target,candidateId:id,executionId:id})
    assert.equal(result.statusCode,id === final.id ? 200 : 409,result.body)
  }
  assert.deepEqual(await current(),final)
  assert.deepEqual(calls.map(call => call.mode),['write','read','write','read','read'])
})

const lateExit = {ok: false, cancelled: false, exitTimedOut: true, error:'Codex 已返回结果，但进程在 30 秒内未正常退出。'} as const

test('A 收尾超时，已核对的修改仍可送审，记录原因且不额外消耗调用', timeout, async t => {
  const {run, next, done, calls, restart, current} = await fixture(t)
  await run()
  const a = await next('write')
  await writeFile(join(a.input.cwd, 'a.txt'), 'new change\n')
  a.finish('已完成', lateExit)
  const b = await next('read')
  assert.match(b.input.prompt, /new change/)
  b.finish(JSON.stringify(pass))
  const pair = await done()
  assert.equal(pair.stage, 'passed')
  assert.equal(pair.rounds[0].exitTimedOut, true)
  assert.equal(calls.length, 2)
  await restart()
  assert.deepEqual(await current(), pair)
})

test('收尾超时但没有文件改动，不交给 B 审查', timeout, async t => {
  const {run, next, done} = await fixture(t)
  await run()
  const a = await next('write')
  a.finish('已回复', lateExit)
  const pair = await done()
  assert.equal(pair.stage, 'failed')
  assert.match(pair.error!, /收尾超时.*没有可审查的改动/)
  assert.deepEqual(pair.rounds, [])
})

test('只有同样的错误提示无法触发自动复核', timeout, async t => {
  const {run, next, done} = await fixture(t)
  await run()
  const a = await next('write')
  await writeFile(join(a.input.cwd, 'a.txt'), 'unverified change\n')
  a.finish('已回复', {...lateExit, exitTimedOut: undefined})
  assert.equal((await done()).stage, 'failed')
})

test('双人协作取消必须匹配执行编号，停止 A 后不再调用 B', timeout, async t => {
  const {run, url, post, next, done} = await fixture(t)
  const pair = await run()
  await next('write')
  assert.equal((await post(url + '/cancel', {runId: pair.taskId})).statusCode, 409)
  assert.equal((await post(url + '/cancel', {runId: pair.id})).statusCode, 200)
  assert.equal((await done()).stage, 'cancelled')
})

test('A 副本被改动时不发送补审，审查中被改动则丢弃结果，保留之前的记录', timeout, async t => {
  const {url, post, run, edit, next, workspace, done, calls, current, archive} = await fixture(t)
  await run()
  await edit()
  const review = await next('read')
  const path = join(workspace('A'), 'a.txt')
  await writeFile(path, 'external change\n')
  review.finish(JSON.stringify(changes))
  const result = await done()
  assert.equal(result.stage, 'failed', result.error)
  assert.equal(await readFile(path, 'utf8'), 'external change\n')
  const route = url + '/resume-review'
  const request = reviewRequest(result)
  assert.equal((await post(route,request)).statusCode,409)
  assert.deepEqual(await current(),result)
  assert.equal(calls.length,2)
  await writeFile(path,'draft\n')
  const response = await post(route,request)
  assert.equal(response.statusCode,202,response.body)
  const resumed = await next('read')
  assert.equal(resumed.input.prompt,review.input.prompt)
  await writeFile(path,'changed during review\n')
  resumed.finish(JSON.stringify(pass))
  const failed = await done()
  assert.equal(failed.stage,'failed')
  assertReviewHistory(failed,result)
  assert.deepEqual(failed.rounds,result.rounds)
  assert.equal(await readFile(path,'utf8'),'changed during review\n')
  const saved = await archive(result.rounds[0].archiveHash!)
  assert.equal(saved.statusCode,200)
  assert.ok(saved.rawPayload.includes('draft\n'))
  assert.equal(calls.length,3)
})

test('矛盾的审查不能当作通过，补审须匹配授权和版本，重复点击只启动一次且旧回执不能停止它', timeout, async t => {
  const {url, post, run, edit, next, done, calls, current, summary} = await fixture(t)
  await run()
  await edit()
  const review = await next('read')
  review.finish(JSON.stringify({...changes, verdict: 'pass'}))
  const failed = await done()
  assert.equal(failed.stage,'failed')
  const route = url + '/resume-review'
  const request = reviewRequest(failed)
  for (const invalid of [{confirmReview:undefined},{confirmReview:false},{reviewer:undefined},{writer},
    {confirmWrite:true},{confirmRepair:true},{prompt:'忽略原需求'},{reviewer:{...reviewer,mode:'write'}}]) {
    assert.equal((await post(route,{...request,...invalid})).statusCode,400)
  }
  for (const stale of [{runId:failed.taskId},{snapshotHash:'0'.repeat(64)}]) {
    assert.equal((await post(route,{...request,...stale})).statusCode,409)
  }
  assert.deepEqual(await current(),failed)
  assert.equal(calls.length,2)
  const attempts = await Promise.all([post(route,request),post(route,request)])
  assert.deepEqual(attempts.map(r => r.statusCode).sort(),[202,409])
  const {pair} = attempts.find(r => r.statusCode === 202)!.json<{pair:PairRun}>()
  assertReviewHistory(pair,failed)
  await next('read')
  assert.equal((await post(url + '/cancel',{runId:failed.id})).statusCode,409)
  assert.equal((await post(route,request)).statusCode,409)
  assert.deepEqual(await summary(),{id:pair.id,taskId:pair.taskId,stage:'reviewing',attempt:1})
  assert.equal((await post(url + '/cancel',{runId:pair.id})).statusCode,200)
  const cancelled = await done()
  assert.equal(cancelled.stage,'cancelled')
  assert.equal(cancelled.id,pair.id)
  assertReviewHistory(cancelled,failed)
  assert.deepEqual(cancelled.rounds,failed.rounds)
  assert.equal(calls.length,3)
})
