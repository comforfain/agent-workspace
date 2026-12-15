import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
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
import type {PairRun} from '../shared/pair.ts'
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
async function fixture(t: TestContext, mode: 'pair' | 'competition') {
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
        await writeFile(join(cwd, 'index.html'), slot ? page(slot) : html + '<p>移到右侧</p>\n')
        input.onEvent({kind:'assistant', text:'完成修改'})
        return {ok:true, cancelled:false}
      })()
      return {done, cancel() {}}
    },
    startRun(input) {
      reviews.push(input.prompt)
      input.onEvent({kind:'assistant', text:JSON.stringify({verdict:'pass', summary:'符合要求', findings:[]})})
      return {done:Promise.resolve({ok:true, cancelled:false}), cancel() {}}
    },
  })
  const store = new Store(join(dataDir, 'workspace.sqlite'))
  const app = await createApp({store, defaultProjectPath:project, agents, dataDir, desktopRoot})
  close = async () => { await app.close(); store.close() }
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
        assert.equal(pair.stage, 'passed', pair.error)
        return
      }
      assert.ok(Date.now() < deadline, '等待模拟助手完成超时')
      await delay(50)
    }
  }
  const list = '/api/projects/' + store.listProjects()[0].id + '/tasks'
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
  const request = {taskId:source.id, mode, candidateId, executionId, snapshotHash, feedback, confirm:true}
  const sourceDir = workspace(source, choice)
  const create = async () => {
    const continued = await post(base + '/continue', request)
    assert.equal(continued.statusCode, 201, continued.body)
    const next = '/api/tasks/' + continued.json<{id:string}>().id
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
    return {next, a:workspace(prepared, 'A'), b:workspace(prepared, 'B')}
  }
  return {base, project, list, get, post, sourceDir, create, finish, writes, reviews, request,
    start:{...approval, seedHash:snapshotHash}}
}

async function untouched(dir: string) {
  assert.equal(await readPage(dir), original)
  await assert.rejects(readStyle(dir), {code:'ENOENT'})
}

test('接着改只接受明确确认和原版标识，选中的 B 版在新 A 启动前完整复制，再交给 B 审查', {timeout:60_000}, async t => {
  const f = await fixture(t, 'competition')
  const url = f.base + '/continue'
  for (const invalid of [{confirm:undefined}, {confirm:false}, {feedback:' '}, {feedback:'字'.repeat(2001)}]) {
    assert.equal((await f.post(url, {...f.request, ...invalid})).statusCode, 400)
  }
  assert.equal((await f.post(url, {...f.request, snapshotHash:wrong})).statusCode, 409)
  assert.equal((await f.get<{tasks:Task[]}>(f.list)).tasks.length, 1)
  const {next, a, b} = await f.create()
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
  assert.match(f.reviews[0], /移到右侧/)
  assert.equal(await readPage(a), page('B') + '<p>移到右侧</p>\n')
  assert.equal(await readPage(f.sourceDir), page('B'))
  assert.equal(await readStyle(f.sourceDir), css('B'))
  await untouched(f.project)
  await untouched(b)
})

test('从双人协作接着改，确认后旧版或新副本被改动都要停下，不能覆盖文件或调用助手', {timeout:60_000}, async t => {
  const f = await fixture(t, 'pair')
  const {next, a, b} = await f.create()
  await writeFile(join(f.sourceDir, 'index.html'), '旧副本上的手动修改')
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
})
