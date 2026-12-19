import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtempDisposable, readFile, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test, type TestContext} from 'node:test'
import {snapshotHash, type CandidateSnapshot} from '../server/competition-diff.ts'
import {pairStore} from '../server/pair-store.ts'
import {checkDraftIndex, writerDraft} from '../server/writer-recovery.ts'
import {checkVersion} from '../shared/local-checks.ts'
import {blockedPairModels, canResumeReview, canResumeWriter, pairAttempt, pairModelRetry, type PairRun} from '../shared/pair.ts'

const writer = {agentId:'codex', model:'writer', reasoningEffort:'low'} as const
const reviewer = {...writer, model:'reviewer'}
const startedAt = '2026-12-15T10:00:00Z'
const finishedAt = '2026-12-15T10:01:00Z'
const denied = (model:string) => "The '" + model + "' model is not supported when using Codex with a ChatGPT account."

function draft(text:string):CandidateSnapshot {
  const baseCommit = 'a'.repeat(40)
  const content = Buffer.from(text)
  const files:CandidateSnapshot['files'] = text ? [{path:'note.txt', status:'added', mode:'100644', content,
    hash:createHash('sha256').update(content).digest('hex')}] : []
  return {baseCommit, files, hash:snapshotHash(baseCommit, files)}
}

async function fixture(t:TestContext, extra:Partial<PairRun> = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'aw-writer-store-'))
  t.after(() => temp.remove())
  const store = pairStore(temp.path)
  const run:PairRun = {id:randomUUID(), taskId:randomUUID(), writer, reviewer, startedAt, finishedAt,
    stage:'interrupted', rounds:[], ...extra}
  store.save(run, true)
  return {store, run, root:temp.path, taskId:run.taskId}
}

test('草稿里有私密文件或凭据时，预览不会带回内容，也不保存备份', async t => {
  const {run,root,store} = await fixture(t)
  const hidden = draft('internal')
  hidden.files[0].path = 'data/example.sqlite'
  const key = draft('-----BEGIN PRIVATE KEY-----')
  for (const version of [hidden,key]) {
    await assert.rejects(writerDraft(run, version, root, [root]), {statusCode:409,message:/可能有私密信息/})
    assert.deepEqual(store.get(run.taskId),run)
  }
})

test('只要暂存区与任务基准不同，就不把磁盘上的文件当成唯一版本', async t => {
  const {root} = await fixture(t)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = (...args:string[]) => promisify(execFile)('git',
    ['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=Test','-c','user.email=test@localhost',...args],
    {cwd:root,env,windowsHide:true})
  await git('init','-q')
  const file = join(root,'note.txt')
  await writeFile(file,'original')
  await git('add','--','note.txt')
  await git('commit','-qm','baseline')
  const hash = (await git('rev-parse','HEAD')).stdout.trim()
  await writeFile(file,'draft')
  await checkDraftIndex(root,hash)
  await git('add','--','note.txt')
  await writeFile(file,'original')
  await assert.rejects(checkDraftIndex(root,hash),{statusCode:409,message:/已暂存的改动/})
  assert.equal(await readFile(file,'utf8'),'original')
  assert.equal((await git('show',':note.txt')).stdout,'draft')
})

test('同一草稿再次中断可复用原包，未登记或损坏的包不能下载或覆盖', async t => {
  const {store, run, root, taskId} = await fixture(t)
  const snapshot = draft('保留这版草稿')
  const hash = store.archive(taskId, snapshot)
  assert.throws(() => store.download(taskId, hash), {statusCode:404})
  const next = store.resumeWriter(run, randomUUID(), writer, reviewer, snapshot)
  assert.equal(next.writerAttempts?.[0].archiveHash, hash)
  assert.throws(() => store.resumeWriter(run, randomUUID(), writer, reviewer, snapshot), {statusCode:409})
  const bytes = store.download(taskId, hash)
  assert.ok(bytes.includes(snapshot.files[0].content!))

  // 模拟写到一半退出，再次打开工作台。即使草稿没变，两次执行也有各自的历史。
  const reopened = pairStore(root)
  const stopped = reopened.get(taskId)!
  assert.equal(stopped.stage, 'interrupted')
  const resumed = reopened.resumeWriter(stopped, randomUUID(), writer, reviewer, snapshot)
  assert.deepEqual(resumed.writerAttempts?.map(item => [item.id, item.archiveHash]), [[run.id, hash], [next.id, hash]])
  const path = join(root, 'pairs', taskId, hash + '.zip')
  bytes[0] ^= 1
  await writeFile(path, bytes)
  assert.throws(() => reopened.download(taskId, hash), {statusCode:409})
  assert.throws(() => reopened.archive(taskId, snapshot), {statusCode:409})
  assert.deepEqual(await readFile(path), bytes)
})

test('有草稿时 A 的模型被拒只能换模型续写，不能按首次启动失败清空历史', async t => {
  const {store, run, taskId} = await fixture(t, {mode:'solo', reviewer:null})
  const snapshot = draft('上一次留下的文件')
  assert.throws(() => store.resumeWriter(run, randomUUID(), writer, reviewer, snapshot), {statusCode:409})
  const next = store.resumeWriter(run, randomUUID(), writer, null, snapshot)
  store.save({...next, stage:'failed', finishedAt, error:denied(writer.model)})
  const failed = store.get(taskId)!
  assert.equal(pairModelRetry({...failed, writerAttempts:undefined}), true)
  assert.equal(pairModelRetry(failed), false)
  assert.equal(canResumeWriter(failed), true)
  assert.throws(() => store.retry({...next, id:randomUUID()}, failed), {statusCode:409})
  const resumed = store.resumeWriter(failed, randomUUID(), {...writer, model:'new'}, null, snapshot)
  assert.deepEqual(blockedPairModels(resumed), [writer])
  assert.equal(resumed.mode, 'solo')
  assert.equal(pairAttempt(resumed), 2)
})

test('B 补审时保留 A 续写前的草稿、来源和被拒历史，三类尝试一起计数', async t => {
  const rejected = {...writer, model:'old'}
  const seedHash = 'c'.repeat(64)
  const {store, run, taskId} = await fixture(t, {seedHash, rejectedAttempts:[{
    id:randomUUID(), writer:rejected, reviewer, startedAt, finishedAt, error:denied(rejected.model),
  }]})
  const next = store.resumeWriter(run, randomUUID(), writer, reviewer, draft('草稿'), seedHash)
  const final = draft('交付版')
  store.save({...next, stage:'cancelled', finishedAt, rounds:[{
    summary:'修改已完成', snapshotHash:final.hash, archiveHash:store.archive(taskId, final),
    files:[{path:'note.txt', status:'added', patch:'+交付版'}],
    localReport:{version:checkVersion, slot:'A', snapshotHash:final.hash, checkedAt:finishedAt,
      checks:[{file:'note.txt', id:'text', label:'文本', status:'pass', detail:'可读'}]},
  }]})
  const stopped = store.get(taskId)!
  assert.equal(canResumeWriter(stopped), false)
  assert.equal(canResumeReview(stopped), true)
  assert.equal(pairAttempt(stopped), 2)
  store.resumeReview(stopped, randomUUID(), reviewer)
  const resumed = store.get(taskId)!
  assert.equal(resumed.stage, 'reviewing')
  assert.equal(resumed.seedHash, seedHash)
  assert.deepEqual(resumed.writerAttempts, stopped.writerAttempts)
  assert.deepEqual(resumed.rejectedAttempts, stopped.rejectedAttempts)
  assert.equal(resumed.reviewAttempts?.[0].id, stopped.id)
  assert.equal(pairAttempt(resumed), 3)
  assert.ok(store.download(taskId, resumed.writerAttempts![0].archiveHash!).includes('草稿'))
  assert.ok(store.download(taskId, resumed.rounds[0].archiveHash!).includes('交付版'))
})
