import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {link, mkdir, mkdtempDisposable, readFile, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test, {after, before} from 'node:test'
import {snapshotHash, type CandidateSnapshot} from '../server/competition-diff.ts'
import {prepareProjectTests} from '../server/project-test-source.ts'
import {testRunnerInput} from '../server/project-test-runner.ts'
import {git} from '../server/worktrees.ts'

const page = 'dns_rule_engine/web_ui.html'
const kept = 'tests/test_base.py'
const extra = 'tests/test_local.py'
const known = [page, 'dns_rule_engine/web.py', 'dns_rule_engine/__init__.py', 'prompts/dns_review_v1.txt',
  'prompts/dns_review_v2.txt', 'data/formal-v1/normal.csv', 'config/rules.json', kept, 'tests/__init__.py']
let temp: Awaited<ReturnType<typeof mkdtempDisposable>>
let root: string, base: string, linked: string

async function put(name: string, value: string | Buffer) {
  await mkdir(dirname(join(root, name)), {recursive:true})
  await writeFile(join(root, name), value)
}
const command = (...args: string[]) => git(root, args, ['-c', 'user.name=Local QA', '-c', 'user.email=qa@localhost',
  '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'])

before(async () => {
  temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-supplement-'))
  root = temp.path
  await command('init', '-q', '--template=', '-b', 'main')
  for (const name of known) await put(name, 'committed')
  for (const name of ['config/tokens.json', 'data/output/raw.csv', 'tests/test_browser.js', 'prompts/user.txt']) {
    await put(name, 'local-only')
  }
  await command('add', '-f', '--', 'dns_rule_engine', 'config', 'data', 'tests', 'prompts')
  await command('commit', '-q', '-m', 'base')
  base = (await command('rev-parse', 'HEAD')).trim()
  const oid = (await command('rev-parse', 'HEAD:' + kept)).trim()
  await command('update-index', '--cacheinfo', '120000,' + oid + ',' + kept)
  await command('commit', '-q', '-m', 'linked')
  linked = (await command('rev-parse', 'HEAD')).trim()
  await put('tests/test_later.py', 'not in original base')
  await command('add', 'tests/test_later.py')
  await command('commit', '-q', '-m', 'added later')
  await put('tests/test_staged.py', 'staged')
  await command('add', 'tests/test_staged.py')
  await put('.git/info/exclude', '/tests/test_local.py\n')
  await put(extra, 'token = "example-token"')
  await put(kept, 'edited after checkout')
  await put('dns_rule_engine/web.py', 'edited after checkout')
})
after(async () => { await temp?.remove() })

type Change = CandidateSnapshot['files'][number]
function change(path: string, data: string | Buffer = 'new UI'): Change {
  const content = Buffer.from(data)
  return {path, content, status:'modified', mode:'100644', hash:createHash('sha256').update(content).digest('hex')}
}
function snapshot(files: Change[] = [], baseCommit = base): CandidateSnapshot {
  return {files, baseCommit, hash:snapshotHash(baseCommit, files)}
}
const pack = (input = snapshot(), extras = [extra]) =>
  prepareProjectTests(root, input, extras, new AbortController().signal)

test('只组装基准文件、选中的改动和批准的本地测试，不使用其他磁盘文件或写入索引', async () => {
  const index = await readFile(join(root,'.git/index'))
  const files = await pack(snapshot([change(page), {...change('tests/new.js'),status:'added'}]))
  assert.equal(testRunnerInput(files).count, 2)
  assert.deepEqual(Object.keys(files).sort(), [...known, extra].sort())
  for (const name of known) assert.equal(Buffer.from(files[name],'base64').toString(), name === page ? 'new UI' : 'committed')
  assert.equal(Buffer.from(files[extra],'base64').toString(), 'token = "example-token"')
  assert.deepEqual(await readFile(join(root,'.git/index')), index)
  assert.equal(await readFile(join(root,'.git/info/exclude'),'utf8'), '/tests/test_local.py\n')
})

test('拒绝越界、同名覆盖、硬链接、基准链接、后来入版或已暂存的额外测试', async () => {
  await put('test_original.py', 'local')
  await link(join(root, 'test_original.py'), join(root, 'tests/test_alias.py'))
  for (const names of [[kept], ['tests/test_alias.py'], ['tests/test_later.py'], ['tests/test_staged.py'],
    ['tests/../test_hidden.py'], ['tests\\test_local.py'], ['tests/test_local.py:alt'], [extra, extra.toUpperCase()]]) {
    await assert.rejects(pack(snapshot(), names), {statusCode:409})
  }
  await assert.rejects(pack(snapshot([],linked),[]), {statusCode:409})
})

test('仅对额外测试中的明确占位符放行，实际执行字节保持不变，紧邻的可疑值仍拦截', async () => {
  const name = 'tests/test_placeholder.py'
  const text = 'password = "secret"\napi_key = "not-valid"\nheaders = {"Authorization": "Bearer token-test-secret"}\n'
  await put(name, text)
  const result = await pack(snapshot(), [name])
  assert.equal(Buffer.from(result[name], 'base64').toString(), text)
  await assert.rejects(pack(snapshot([change(page, text)])), {statusCode:409})
  for (const value of ['Bearer token-test-secret-ZZZ', 'password = "valueSecret"', 'token = "n0t-valid"']) {
    await put(name, text + value)
    await assert.rejects(pack(snapshot(), [name]), {statusCode:409})
  }
})

test('不拿原版替代缺失或篡改的文件，拒绝候选改动 Python 测试、未知模块或损坏的快照', async () => {
  const edit = change(page)
  for (const invalid of [snapshot([change(kept)]), snapshot([change('dns_rule_engine/sub/program.py')]),
    snapshot([{...edit, content:null, hash:null, status:'deleted'}]), snapshot([edit,edit]),
    snapshot([{...edit,content:Buffer.from('different')}]), {...snapshot([edit]),hash:'0'.repeat(64)},
    snapshot([change(page, Buffer.from([0]))]),snapshot([change(page, Buffer.from([255]))]),
    snapshot([change(page, Buffer.alloc(1024 * 1024 + 1, 97))])]) {
    await assert.rejects(pack(invalid,[]), {statusCode:409})
  }
})

test('即使用户允许本地补测，明显凭据、私钥、二进制和超限文件也不能进入容器或错误消息', async () => {
  const name = 'tests/test_blocked.py'
  for (const bad of ['-----BEGIN PRIVATE KEY-----', 'api_key = "sk-' + 'Ab01'.repeat(9) + '"',
    'password = "pQ12' + 'aB12'.repeat(7) + '"', Buffer.from([0]), Buffer.from([252]), Buffer.alloc(1024 * 1024 + 1)]) {
    await put(name,bad)
    await assert.rejects(pack(snapshot(),[name]), (e: Error) => {
      assert.doesNotMatch(e.message, /BEGIN|Ab01|pQ12|test_blocked/)
      return true
    })
  }
  await assert.rejects(prepareProjectTests(root, snapshot(), [name], AbortSignal.abort()), {name:'AbortError'})
})

test('合计大小和数量按所有实际文件计算，共用的 Git 对象也不能绕过限制', async () => {
  const many = Array.from({length:256}, (_, i) => ({...change('config/settings-' + i + '.json'), status:'added' as const}))
  await assert.rejects(pack(snapshot(many)), /256/)
  const content = Buffer.alloc(1024 * 1024, 97)
  const large = many.slice(0,5).map(f => ({...change(f.path,content), status:'added' as const}))
  await assert.rejects(pack(snapshot(large)), /5 MiB/)
})
