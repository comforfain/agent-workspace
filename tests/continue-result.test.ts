import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdir, mkdtempDisposable, readFile, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test, {type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {promisify} from 'node:util'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import type {Task} from '../server/task-store.ts'
import type {PairRun, WriterDraft} from '../shared/pair.ts'
import type {LocalReport} from '../shared/local-checks.ts'
import {pairStore} from '../server/pair-store.ts'
import type {PreviewResponse, PreviewSource} from '../shared/preview.ts'

const writer = {agentId:'codex', model:'fixture-writer', reasoningEffort:'low'}
const reviewer = {...writer, model:'fixture-reviewer'}
const approval = {writer, reviewer, confirmWrite:true, confirmReview:true, confirmRepair:true}
const draft = {title:'阅读清单', goal:'给清单加上筛选按钮', acceptance:'不能改变书目顺序'}
const feedback = '把筛选按钮移到标题右侧'
const original = '<h1>阅读清单</h1>\n'
const page = (slot: string) => original + '<button>筛选 ' + slot + '</button>\n'
const css = (slot: string) => '.edition-' + slot + ' {color:green}\n'
const readPage = (dir: string) => readFile(join(dir, 'index.html'), 'utf8')
const readStyle = (dir: string) => readFile(join(dir, 'assets', 'theme.css'), 'utf8')
const workspace = (task: Task, slot: string) => task.workspaces.find(w => w.slot === slot)!.path
const wrong = '0'.repeat(64)

// 所有 Git 分支、工作目录和应用数据都在本次测试的临时目录内。助手只读写虚构页面。
async function fixture(t: TestContext, mode: 'pair' | 'competition', lostCheck = false, stopFirstContinuation = false) {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-cr-'))
  let close = async () => {}
  t.after(async () => {
    try { await close() } finally {
      // 新副本预检被拒绝时，并行的 Git 子进程可能还在收尾，Windows 会短暂占用目录。
      for (let attempt = 0; ; attempt++) {
        try { await temp.remove(); break }
        catch (error) {
          if (attempt >= 5 || !['EBUSY','ENOTEMPTY','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          await delay(100 * (attempt + 1))
        }
      }
    }
  })
  const project = join(temp.path, 'p'), dataDir = join(temp.path, 'd'), desktopRoot = join(temp.path, 'w')
  await mkdir(project)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = (...args: string[]) => promisify(execFile)('git', [
    '-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','commit.gpgsign=false',
    '-c','user.name=Workspace QA','-c','user.email=qa@localhost', ...args,
  ], {cwd:project, windowsHide:true, env:{...env, GIT_ALLOW_PROTOCOL:'', GIT_TERMINAL_PROMPT:'0'}})
  await git('init', '-b', 'main')
  await git('config', 'core.autocrlf', 'false')
  await writeFile(join(project, 'index.html'), original)
  await git('add', '--', 'index.html')
  await git('commit', '-m', 'baseline')
  const runtime = {name:'fixture', installed:true, version:'test'}
  let source: Task
  const writes: {cwd:string; prompt:string; html:string; style?:string}[] = []
  const reviews: string[] = []
  const agents = nativeAgents({
    runtimes:{codex:runtime, antigravity:runtime},
    models:[writer, reviewer].map(({model}) => ({model, efforts:['low']})),
    startWrite(input) {
      const {cwd, prompt} = input
      const slot = source.workspaces.find(w => w.path === cwd)?.slot
      const done = (async () => {
        const html = await readPage(cwd)
        // 模拟 A 在第一次改动之前立即读取旧版。启动后再复制或仅在提示词里说已复制都会失败。
        writes.push({cwd, prompt, html, style:slot ? undefined : await readStyle(cwd)})
        if (slot) {
          await mkdir(join(cwd, 'assets'))
          await writeFile(join(cwd, 'assets', 'theme.css'), css(slot))
        }
        if (lostCheck) {
          // 旧 A 没问题，旧 B 有语法错误。续改 A 第一轮修好，最后一轮却去掉了整段脚本。
          const script = slot === 'B' ? '<script>const n = ;</script>'
            : !slot && reviews.length ? '<p>已调整</p>' : '<script>const n = 1;</script>'
          await writeFile(join(cwd,'assets','filter.html'),script)
        }
        if (!slot && stopFirstContinuation) {
          stopFirstContinuation = false
          await writeFile(join(cwd, 'index.html'), html + '<p>未完成的布局</p>\n')
          return {ok:false, cancelled:false, error:'模拟中断'}
        }
        await writeFile(join(cwd, 'index.html'), slot ? page(slot) : html + '<p>移到右侧</p>\n')
        input.onEvent({kind:'assistant', text:'完成修改'})
        return {ok:true, cancelled:false}
      })()
      return {done, cancel() {}}
    },
    startRun(input) {
      reviews.push(input.prompt)
      const review = lostCheck && reviews.length === 1
        ? {verdict:'changes',summary:'还要调整',findings:[{file:'index.html',problem:'筛选按钮不明显',fix:'加大按钮'}]}
        : {verdict:'pass', summary:'符合要求', findings:[]}
      input.onEvent({kind:'assistant', text:JSON.stringify(review)})
      return {done:Promise.resolve({ok:true, cancelled:false}), cancel() {}}
    },
  })
  async function open() {
    const store = new Store(join(dataDir, 'workspace.sqlite'))
    const instance = await createApp({store, defaultProjectPath:project, agents, dataDir, desktopRoot})
    instance.addHook('onClose', async () => store.close())
    return instance
  }
  let app = await open()
  close = async () => { await app.close() }
  const restart = async () => { await app.close(); app = await open() }
  const post = (url: string, payload: object = {}) => app.inject({method:'POST', url, payload})
  const get = async <T>(url: string) => {
    const response = await app.inject(url)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<T>()
  }
  const prepare = async (base: string) => {
    const response = await post(base + '/approve')
    assert.equal(response.statusCode, 200, response.body)
    return response.json<Task>()
  }
  const finish = async (base: string, kind: 'pair' | 'competition') => {
    const deadline = Date.now() + 25_000
    for (;;) {
      const {pair, competition} = await get<{pair?:PairRun; competition?:{finishedAt?:string}}>(base + '/competition')
      if (kind === 'competition' && competition?.finishedAt) return
      if (kind === 'pair' && pair?.finishedAt) {
        assert.equal(pair.stage, lostCheck ? 'attention' : 'passed', pair.error)
        return
      }
      assert.ok(Date.now() < deadline, '等待模拟助手完成超时')
      await delay(50)
    }
  }
  const list = '/api/projects/' + (await get<{projects:{id:string}[]}>('/api/state')).projects[0].id + '/tasks'
  const created = await post(list, draft)
  assert.equal(created.statusCode, 201, created.body)
  const base = '/api/tasks/' + created.json<Task>().id
  source = await prepare(base)
  const response = await post(base + '/' + mode, mode === 'pair' ? approval
    : {confirmWrite:true, assignments:{A:writer, B:reviewer}})
  assert.equal(response.statusCode, 202, response.body)
  await finish(base, mode)
  const choice = mode === 'pair' ? 'A' : 'B'
  const item = mode === 'pair' ? (await get<{item:PreviewSource}>(base + '/pair/preview')).item
    : (await get<PreviewResponse>(base + '/preview')).items.find(item => item.slot === choice)
  assert.ok(item && 'html' in item && item.snapshotHash, JSON.stringify(item))
  assert.equal(item.html, page(choice))
  const {candidateId, executionId, snapshotHash} = item
  const request = {taskId:source.id, mode, candidateId, executionId, snapshotHash, feedback, confirm:true, requestId:randomUUID()}
  const sourceDir = workspace(source, choice)
  const create = async (concurrent=false) => {
    const submit = () => post(base + '/continue', request)
    const responses = await Promise.all(concurrent ? [submit(),submit()] : [submit()])
    const [continued,replay] = responses.sort((a,b)=>b.statusCode-a.statusCode)
    assert.equal(continued.statusCode, 201, continued.body)
    const {id} = continued.json<{id:string}>()
    const receipt = {id,requestId:request.requestId}
    assert.deepEqual(continued.json(),receipt)
    if (concurrent) {
      assert.ok(replay)
      assert.equal(replay.statusCode,200,replay.body)
      assert.deepEqual(replay.json(),receipt)
      assert.equal((await get<{tasks:Task[]}>(list)).tasks.length,2)
    }
    const next = '/api/tasks/' + id
    assert.notEqual(next, base)
    const task = await get<Task>(next)
    assert.equal(task.status, 'awaiting_approval')
    assert.deepEqual(task.workspaces, [])
    assert.ok(task.goal.includes(draft.goal) && task.goal.includes(feedback))
    assert.equal(task.acceptance, draft.acceptance)
    assert.equal(task.baseCommit, source.baseCommit)
    const prepared = await prepare(next)
    const data = await get<{continuation:unknown}>(next + '/competition')
    assert.deepEqual(data.continuation, {choice, snapshotHash})
    for (const w of prepared.workspaces) {
      assert.ok(!source.workspaces.some(old => old.path === w.path))
      await untouched(w.path)
    }
    assert.equal(writes.length + reviews.length, 2)
    return {next, receipt, a:workspace(prepared, 'A'), b:workspace(prepared, 'B')}
  }
  return {base, project, list, get, post, sourceDir, create, finish, writes, reviews, request, dataDir, restart,
    start:{...approval, seedHash:snapshotHash}}
}

async function untouched(dir: string) {
  assert.equal(await readPage(dir), original)
  await assert.rejects(readStyle(dir), {code:'ENOENT'})
}

test('接着修改之前选用的 B 版时不重新复制，保留中断前的布局和原检查记录', {timeout:90_000}, async t => {
  const f = await fixture(t,'competition',false,true)
  const {next,a,b} = await f.create()
  const url = next + '/pair'
  const start = await f.post(url, f.start)
  assert.equal(start.statusCode,202,start.body)
  const read = async () => (await f.get<{pair:PairRun}>(url)).pair
  let prior = await read()
  while (!prior.finishedAt) {
    await delay(80)
    prior = await read()
  }
  assert.equal(prior.stage,'failed')
  assert.equal(prior.followUp?.snapshotHash,f.request.snapshotHash)
  const partial = page('B') + '<p>未完成的布局</p>\n'
  assert.equal(await readPage(a),partial)
  const preview = await f.post(url + '/writer-draft',{runId:prior.id})
  assert.equal(preview.statusCode,200,preview.body)
  const {draft} = preview.json<{draft:WriterDraft}>()
  assert.ok(draft.files.some(item => item.patch.includes('未完成的布局')))
  const request = {runId:prior.id,snapshotHash:draft.snapshotHash,writer,reviewer,confirmWrite:true,confirmReview:true}
  const route = url + '/resume-writer'
  await writeFile(join(f.sourceDir,'index.html'),page('changed'))
  assert.equal((await f.post(route, request)).statusCode,409)
  assert.equal(await readPage(a),partial)
  assert.equal(f.writes.length,3)
  await writeFile(join(f.sourceDir,'index.html'),page('B'))
  const resumed = await f.post(route, request)
  assert.equal(resumed.statusCode,202,resumed.body)
  await f.finish(next,'pair')
  const result = await read()
  assert.equal(f.writes.length,4)
  assert.equal(f.writes.at(-1)?.html,partial)
  assert.equal(f.reviews.length,1)
  assert.equal(await readPage(a),partial + '<p>移到右侧</p>\n')
  assert.deepEqual(result.followUp,prior.followUp)
  assert.equal(result.writerAttempts?.[0].snapshotHash,draft.snapshotHash)
  await untouched(b)
  await untouched(f.project)
})

test('接着改按请求编号去重，确认的 B 版在新 A 启动前完整复制，再交给 B 审查', {timeout:60_000}, async t => {
  const f = await fixture(t, 'competition')
  const url = f.base + '/continue'
  for (const invalid of [{confirm:undefined}, {confirm:false}, {feedback:' '}, {feedback:'字'.repeat(2001)},
    {requestId:undefined}, {requestId:null}, {requestId:'bad'}, {requestId:'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'}]) {
    assert.equal((await f.post(url, {...f.request, ...invalid})).statusCode, 400)
  }
  assert.equal((await f.post(url, {...f.request, snapshotHash:wrong})).statusCode, 409)
  assert.equal((await f.get<{tasks:Task[]}>(f.list)).tasks.length, 1)
  const {next, a, b, receipt} = await f.create(true)
  for (const change of [{feedback:'改成放在底部'}, {snapshotHash:wrong}, {candidateId:randomUUID()}, {executionId:randomUUID()}]) {
    assert.equal((await f.post(url,{...f.request,...change})).statusCode,409)
  }
  assert.equal((await f.post(url,{...f.request,confirm:false})).statusCode,400)
  const replay = await f.post(url,f.request)
  assert.equal(replay.statusCode,200,replay.body)
  assert.deepEqual(replay.json(),receipt)
  assert.equal((await f.get<{tasks:Task[]}>(f.list)).tasks.length,2)
  assert.equal((await f.post(next + '/competition', {confirmWrite:true})).statusCode, 409)
  assert.equal((await f.post(next + '/pair', approval)).statusCode, 409)
  assert.equal((await f.post(next + '/pair', {...approval, seedHash:wrong})).statusCode, 409)
  assert.equal(f.writes.length, 2)
  await untouched(a)
  const started = await f.post(next + '/pair', f.start)
  assert.equal(started.statusCode, 202, started.body)
  await f.finish(next, 'pair')
  assert.equal(f.writes.length, 3)
  const last = f.writes[2]
  assert.equal(last.cwd, a)
  assert.equal(last.html, page('B'))
  assert.equal(last.style, css('B'))
  for (const text of [draft.goal, feedback, draft.acceptance]) assert.ok(last.prompt.includes(text))
  assert.equal(f.reviews.length, 1)
  assert.match(f.reviews[0], /筛选 B/)
  const result = (await f.get<{pair:PairRun}>(next + '/pair')).pair
  assert.equal(result.followUp?.choice,'B')
  assert.equal(result.followUp?.snapshotHash,f.request.snapshotHash)
  assert.deepEqual(result.followUp?.issues,[])
  assert.match(f.reviews[0], /移到右侧/)
  assert.equal(await readPage(a), page('B') + '<p>移到右侧</p>\n')
  assert.equal(await readPage(f.sourceDir), page('B'))
  assert.equal(await readStyle(f.sourceDir), css('B'))
  await untouched(f.project)
  await untouched(b)
})

test('续改 B 时首轮修好、末轮去掉脚本不能判为通过，重读与手动复验保留原问题', {timeout:90_000}, async t => {
  const f = await fixture(t,'competition',true)
  const {next} = await f.create()
  const response = await f.post(next + '/pair',f.start)
  assert.equal(response.statusCode,202,response.body)
  await f.finish(next,'pair')
  const run = (await f.get<{pair:PairRun}>(next + '/pair')).pair
  const origin = (await f.get<{continuation:{sourceTaskId:string}}>(next + '/competition')).continuation
  assert.equal(origin.sourceTaskId,f.request.taskId)
  assert.equal(run.followUp?.choice,'B')
  assert.equal(run.followUp?.snapshotHash,f.request.snapshotHash)
  assert.deepEqual(run.followUp?.issues,[{file:'assets/filter.html',id:'syntax',label:'网页内的脚本语法'}])
  assert.deepEqual(pairStore(f.dataDir).get(run.taskId,true)?.followUp,run.followUp)
  const filter = (report:LocalReport) => report.checks.find(c => c.file === 'assets/filter.html' && c.id === 'syntax')
  assert.equal(filter(run.rounds[0].localReport!)?.status,'pass')
  assert.equal(filter(run.rounds[1].localReport!)?.unverified,true)
  const check = await f.post(next + '/result-check',{mode:'pair',taskId:run.taskId,candidateId:run.id,executionId:run.id,
    snapshotHash:run.rounds[1].snapshotHash,slot:'A',confirm:true})
  assert.equal(check.statusCode,200,check.body)
  assert.equal(filter(check.json<{report:LocalReport}>().report)?.unverified,true)
  assert.equal(f.writes.length,4)
  assert.equal(f.reviews.length,2)
  await untouched(f.project)
})

test('双人续改重启后可找回旧回执，来源或新副本被改动仍拦截执行，来源记录损坏拒绝重放', {timeout:60_000}, async t => {
  const f = await fixture(t, 'pair')
  const {next, a, b, receipt} = await f.create()
  const url = f.base + '/continue'
  await writeFile(join(f.sourceDir, 'index.html'), '旧副本上的手动修改')
  await f.restart()
  // 同号只找回旧任务。另开任务和开始执行仍须核对现有文件。
  const replay = await f.post(url,f.request)
  assert.equal(replay.statusCode,200,replay.body)
  assert.deepEqual(replay.json(),receipt)
  assert.equal((await f.post(url,{...f.request,requestId:randomUUID()})).statusCode,409)
  assert.equal((await f.post(url,{...f.request,feedback:'改为加大按钮'})).statusCode,409)
  assert.equal((await f.post(next + '/pair', f.start)).statusCode, 409)
  assert.equal(await readPage(f.sourceDir), '旧副本上的手动修改')
  await untouched(a)
  await writeFile(join(f.sourceDir, 'index.html'), page('A'))
  await writeFile(join(a, 'index.html'), '新副本上的手动修改')
  assert.equal((await f.post(next + '/pair', f.start)).statusCode, 409)
  assert.equal(await readPage(a), '新副本上的手动修改')
  await assert.rejects(readStyle(a), {code:'ENOENT'})
  assert.equal(await readPage(f.sourceDir), page('A'))
  await untouched(f.project)
  await untouched(b)
  assert.equal(f.writes.length, 1)
  assert.equal(f.reviews.length, 1)
  assert.equal((await f.get<{pair:PairRun | null}>(next + '/pair')).pair, null)
  await writeFile(join(f.dataDir,'continue-'+receipt.id+'.json'),'{}')
  assert.equal((await f.post(url,f.request)).statusCode,409)
  assert.equal((await f.get<{tasks:Task[]}>(f.list)).tasks.length,2)
})
