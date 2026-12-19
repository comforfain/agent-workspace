import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempDisposable} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test, {type TestContext} from 'node:test'
import {snapshotHash, type CandidateSnapshot} from '../server/competition-diff.ts'
import {combineKnown, inspectKnown, inspectResult, localFindings} from '../server/local-checks.ts'
import type {CheckRef} from '../shared/follow-up.ts'
import {checkVersion, type LocalReport} from '../shared/local-checks.ts'

const issue = (file:string,id = 'syntax'):CheckRef => ({file,id,label:id})
const conflict = '<<<<<<< HEAD\n甲\n=======\n乙\n>>>>>>> other\n'
const syntaxError = 'const HIDDEN_FIXTURE = ;'
const fixed = 'const value = 1;'

// 只建临时裸库，写入合成的 Git 对象。没有检出目录，也就没有可供检查器误读的磁盘副本。
async function fixture(t:TestContext, entries:Record<string,string|Buffer>) {
  const dir = await mkdtempDisposable(join(tmpdir(),'aw-known-'))
  t.after(() => dir.remove())
  const project = dir.path
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = (args:string[],input?:string|Buffer) => execFileSync('git',[
    '-c','core.hooksPath=/dev/null','-c','user.name=Fixture','-c','user.email=fixture@localhost',...args,
  ], {cwd:project,input,windowsHide:true,timeout:10000,env:{...env,GIT_ALLOW_PROTOCOL:'',GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}}).toString().trim()
  git(['init','--quiet','--bare'])
  const blobs = new Map<string|Buffer,string>()
  const tree = git(['mktree','-z'],Object.entries(entries).map(([file,content]) => {
    if (!blobs.has(content)) blobs.set(content,git(['hash-object','-w','--stdin'],content))
    return (file === 'link.js' ? '120000' : '100644') + ' blob ' + blobs.get(content) + '\t' + file + '\0'
  }).join(''))
  const base = git(['commit-tree',tree,'-m','fixture'])
  function snapshot(changes:Record<string,string|null>):CandidateSnapshot {
    const files:CandidateSnapshot['files'] = Object.entries(changes).map(([path,text]) => {
      const content = text === null ? null : Buffer.from(text)
      return {path,content,mode:'100644',status:!content ? 'deleted' : path in entries ? 'modified' : 'added',
        hash:content && createHash('sha256').update(content).digest('hex')}
    })
    return {files,baseCommit:base,hash:snapshotHash(base,files)}
  }
  return {project,base,snapshot,inspect:(refs:CheckRef[],result?:CandidateSnapshot) =>
    inspectKnown(project,base,refs,undefined,result)}
}

test('采用时的语法错误、冲突仍在时判失败，复查未改的文件，只返回指定项目', async t => {
  const {project,inspect,snapshot} = await fixture(t,{'app.js':syntaxError + ' const b = ;',
    'notes.txt':conflict,'good.json':'{}','task-count.mjs':'export function countTasks() { return 0 }'})
  const refs = [issue('app.js'),issue('notes.txt','conflict'),issue('good.json'),issue('task-count.mjs','markdown-count')]
  const before = await inspect(refs)
  assert.deepEqual(before.map(c => c.status),['fail','fail','pass','fail'])
  assert.doesNotMatch(JSON.stringify(before),/新增|HIDDEN_FIXTURE/)
  const reduced = snapshot({'app.js':syntaxError,'notes.txt':'说明\n' + conflict})
  const ordinary = await inspectResult(project,reduced,'A')
  assert.deepEqual(ordinary.checks.filter(c => c.id === 'syntax' && c.file === 'app.js' ||
    c.id === 'conflict' && c.file === 'notes.txt').map(c => c.status),['skip','skip'])
  const strict = await inspect(refs,reduced)
  assert.deepEqual(strict.map(c => c.status),['fail','fail','pass','fail'])
  const combined = combineKnown(ordinary,strict)
  assert.equal(localFindings(combined).length,3)
  assert.strictEqual((await inspectResult(project,reduced,'B')).checks,ordinary.checks)
  assert.equal(localFindings(ordinary).length,0)
  const current = await inspect(refs,snapshot({'app.js':fixed,'notes.txt':'已经处理','good.json':'{'}))
  assert.deepEqual(current.map(c => c.status),['pass','pass','fail','fail'])
})

test('删除、改名、缺失、模糊或不支持的项和不宜读取的文件只记为未核实', async t => {
  const privateText = 'const password = "private-1234567";'
  const {inspect,snapshot} = await fixture(t,{'old.js':syntaxError,'app.js':fixed,'other.js':fixed,
    'link.js':'app.js','big.js':' '.repeat(256 * 1024 + 1),'binary.js':Buffer.from([0xff]),'private.js':privateText,
    'now.js':fixed,'page.html':'<h1>页面已改</h1>','.env.js':fixed})
  const refs = [issue('old.js'),issue('missing.js'),issue('app.js'),issue('app.js'),issue('app.js','unknown'),
    {...issue('other.js'),ambiguous:true as const},issue('link.js'),issue('big.js'),issue('binary.js'),
    issue('private.js'),issue('now.js'),issue('page.html','jobs-search'),issue('.env.js'),issue('../app.js')]
  const result = await inspect(refs,snapshot({'old.js':null,'renamed.js':fixed,'now.js':privateText,'private.js':fixed}))
  assert.deepEqual(result.map(c => [c.file,c.id]),refs.map(c => [c.file,c.id]))
  assert.ok(result.every(c => c.status === 'skip' && c.unverified && !c.fix))
  assert.doesNotMatch(JSON.stringify(result),/private-1234567/)
})

test('基准、清单、内容或路径不可信时不回退到原文件，取消必须向外传递', async t => {
  const {inspect,snapshot,project,base} = await fixture(t,{'a.js':fixed})
  const original = snapshot({'a.js':syntaxError})
  const [file] = original.files
  const duplicate = [file,file]
  for (const change of [{...original,hash:'0'.repeat(64)}, {...original,baseCommit:'1'.repeat(40)},
    {...original,files:[{...file,content:Buffer.from(fixed)}]},
    {...original,files:duplicate,hash:snapshotHash(base,duplicate)}]) {
    const result = await inspect([issue('a.js')],change)
    assert.equal(result[0].status,'skip')
    assert.equal(result[0].unverified,true)
  }
  const unavailable = await inspectKnown(project,'0'.repeat(40),[issue('a.js')])
  assert.equal(unavailable[0].unverified,true)
  await assert.rejects(inspectKnown(project,base,[issue('a.js')],AbortSignal.abort()),{name:'AbortError'})
})

test('已知项也限制总字节和文件数，超出的部分不影响已完成的检查', async t => {
  const large = Array.from({length:9},(_,i) => 'big' + i + '.txt')
  const small = Array.from({length:33},(_,i) => 'small' + i + '.txt')
  const {inspect} = await fixture(t,Object.fromEntries([...large,...small].map(name =>
    [name,name.startsWith('big') ? ' '.repeat(256 * 1024) : '内容'])))
  for (const files of [large,small]) {
    const result = await inspect(files.map(file => issue(file,'conflict')))
    assert.ok(result.slice(0,-1).every(c => c.status === 'pass'))
    assert.equal(result.at(-1)?.status,'skip')
    assert.equal(result.at(-1)?.unverified,true)
  }
})

test('合并按文件与检查编号去重，不吞失败，不改变缓存或拿重复项证明通过', () => {
  const ok = {...issue('a.js'),status:'pass' as const,detail:'正常'}
  const fail = {...ok,status:'fail' as const,detail:'仍有问题'}
  const missing = {...ok,status:'skip' as const,unverified:true}
  const other = {...fail,file:'b.js'}
  const report = (checks:LocalReport['checks']):LocalReport => ({version:checkVersion,slot:'B',
    checkedAt:new Date().toISOString(),snapshotHash:'a'.repeat(64),checks:[other,...checks]})
  for (const [before,after] of [[[fail],[ok]],[[ok],[fail]],[[fail],[missing]],[[ok,fail],[ok]],[[ok],[fail,ok]]]) {
    const source = report(before)
    const merged = combineKnown(source,after)
    assert.deepEqual(merged.checks,[other,fail])
    assert.deepEqual(source.checks,[other,...before])
  }
  assert.deepEqual(combineKnown(report([missing]),[ok]).checks,[other,ok])
  assert.deepEqual(combineKnown(report([ok]),[missing]).checks,[other,missing])
  assert.equal(combineKnown(report([ok,ok]),[ok]).checks[1].unverified,true)
  assert.equal(combineKnown(report([]),[ok,ok]).checks[1].unverified,true)
})
