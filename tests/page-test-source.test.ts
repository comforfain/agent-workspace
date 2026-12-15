import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtempDisposable, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test, {after, before} from 'node:test'
import {snapshotHash, type CandidateSnapshot} from '../server/competition-diff.ts'
import {pageTestSource} from '../server/page-test-source.ts'
import {git} from '../server/worktrees.ts'

type Edit = CandidateSnapshot['files'][number]
const page = 'dns_rule_engine/web_ui.html'
const testFile = 'tests/test_web_ui_races.js'
const example = '<main>示例</main><script>let x = 1</script>'
const untrusted = 'console.log("not a test")\r\n'
const unsupported = {statusCode:409, message:/脚本的版本还不支持/}
const invalid = {statusCode:409, message:/^没能核对页面或测试文件，请重新打开任务，确认文件完整。$/}
let temp: Awaited<ReturnType<typeof mkdtempDisposable>>
let root: string, noTest: string, base: string, link: string, tree: string
const run = (...args: string[]) => git(root,args,['-c','user.name=QA','-c','user.email=qa@localhost',
  '-c','commit.gpgsign=false','-c','core.autocrlf=false']).then(result => result.trim())

before(async () => {
  temp = await mkdtempDisposable(join(await realpath(tmpdir()),'aw-page-source-'))
  root = temp.path
  await run('init','-q','-b','main','--template=')
  await mkdir(join(root,'tests'))
  await mkdir(join(root,'dns_rule_engine'))
  await writeFile(join(root,page),example)
  await run('add','--',page)
  await run('commit','-q','-m','page')
  noTest = await run('rev-parse','HEAD')
  await writeFile(join(root,testFile),untrusted)
  await run('add','--',testFile)
  await run('commit','-q','-m','script')
  base = await run('rev-parse','HEAD')
  tree = await run('rev-parse','HEAD^{tree}')
  const id = await run('rev-parse','HEAD:' + testFile)
  await run('update-index','--cacheinfo','120000,'+id+','+testFile)
  await run('commit','-q','-m','link')
  link = await run('rev-parse','HEAD')
  // 工作目录中故意放入损坏的内容，若错误地从磁盘读取，正常的结构检查就会失败。
  await writeFile(join(root,page),Buffer.from([255]))
  await writeFile(join(root,testFile),Buffer.from([255]))
})
after(async () => {await temp?.remove()})

function file(path: string, value: string | Buffer, status: Edit['status'] = 'modified'): Edit {
  const content = typeof value === 'string' ? Buffer.from(value) : value
  return {path,status,mode:'100644',hash:createHash('sha256').update(content).digest('hex'),content}
}
function snap(files: Edit[] = [], baseCommit = base): CandidateSnapshot {
  return {baseCommit,files,hash:snapshotHash(baseCommit,files)}
}

test('只从基准和快照选取输入，无测试时隐藏，结构正常但脚本版本未知时明确阻止', async () => {
  assert.equal(await pageTestSource(root,snap([],noTest)),undefined)
  const added = file(testFile,untrusted,'added')
  for (const input of [snap(),snap([added],noTest),snap([file(page,example),added],noTest),
    snap([file(testFile,untrusted),file('notes.txt',Buffer.from([255]),'added')])]) {
    await assert.rejects(pageTestSource(root,input),unsupported)
  }
})

test('拒绝失效快照、错误文件状态、别名、链接与删除，绝不退回旧版测试', async () => {
  const edit = file(testFile,untrusted)
  for (const input of [
    snap([],tree),snap([],link),snap([], '--help'),snap([], 'e'.repeat(40)),
    snap([edit],noTest),snap([{...edit,status:'added'}]),snap([edit,edit]),snap([edit],link),
    snap([{...edit,mode:'120000' as Edit['mode']}]),snap([{...edit,content:Buffer.from('changed')}]),
    snap([{...edit,status:'deleted',hash:null,content:null}]),snap([{...edit,path:page,status:'deleted'}]),
    snap([{...edit,path:testFile.toUpperCase()}]),snap([{...edit,path:'tests/../'+testFile}]),
    {...snap([edit]),hash:'f'.repeat(64)},
  ]) await assert.rejects(pageTestSource(root,input),invalid)
})

test('不读取外部脚本，拒绝空页面、多脚本、不安全文本和超限输入，异常不返回源码', async () => {
  for (const html of ['', '<script> </script>', '<script src="offline.js"></script>',
    example+example, example+'<script type="module">0</script>', '<script>password="LOCAL_TOKEN_834"</script>',
    '<script>'+'x'.repeat(240*1024+1)+'</script>', 'x'.repeat(1024*1024)+example,Buffer.from([255])]) {
    await assert.rejects(pageTestSource(root,snap([file(page,html)])),invalid)
  }
  for (const js of ['','\0','x'.repeat(16*1024+1),'password="LOCAL_TOKEN_834"',Buffer.from([255])]) {
    await assert.rejects(pageTestSource(root,snap([file(testFile,js)])),invalid)
  }
})
