import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { promisify } from 'node:util'
import { snapshotHash, type CandidateSnapshot } from '../server/competition-diff.ts'
import { isProjectTrialEntry, projectTrialFiles } from '../server/project-trial-source.ts'

const entry = 'dns_rule_engine/web_ui.html'
const prompt = 'prompts/dns_review_v1.txt'
const modules = ['__init__', 'web', 'pipeline', 'cli', 'calibration', 'comparison', 'config', 'demo', 'engine',
  'features', 'io', 'llm', 'llm_config', 'models', 'provenance', 'reporting', 'storage'].map(name => 'dns_rule_engine/' + name + '.py')
const files = [...modules, entry, prompt]
let temp: Awaited<ReturnType<typeof mkdtempDisposable>>
let base: string, missing: string, linked: string

before(async () => {
  temp = await mkdtempDisposable(join(tmpdir(), 'trial-source-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'core.autocrlf=false', '-c', 'user.name=Workspace QA', '-c', 'user.email=qa@localhost', ...args,
  ], {cwd: temp.path, windowsHide: true, env: {...env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0'}})).stdout.trim()
  await git('init', '-b', 'main')
  await mkdir(join(temp.path, 'dns_rule_engine'))
  await mkdir(join(temp.path, 'prompts'))
  for (const name of modules) await writeFile(join(temp.path, name), 'pass\n')
  await writeFile(join(temp.path, entry), '<h1>基准</h1>')
  await writeFile(join(temp.path, 'dns_rule_engine/extra.py'), 'not allowed')
  await writeFile(join(temp.path, 'config.json'), 'not allowed')
  await writeFile(join(temp.path, '.gitignore'), 'data.db\n')
  await writeFile(join(temp.path, 'data.db'), 'not allowed')
  await git('add', '--', 'dns_rule_engine', 'config.json', '.gitignore')
  await git('commit', '-m', 'no prompt')
  missing = await git('rev-parse', 'HEAD')
  await writeFile(join(temp.path, prompt), '基准提示\n')
  await git('add', '--', prompt)
  await git('commit', '-m', 'base')
  base = await git('rev-parse', 'HEAD')
  // 仅在测试仓库的索引记录链接，无需系统创建符号链接的权限。
  await git('update-index', '--cacheinfo', '120000,' + await git('rev-parse', 'HEAD:' + prompt) + ',' + prompt)
  await git('commit', '-m', 'linked prompt')
  linked = await git('rev-parse', 'HEAD')
  await writeFile(join(temp.path, prompt), '当前磁盘上的内容\n')
})
after(async () => { await temp?.remove() })

type Change = CandidateSnapshot['files'][number]
function change(path: string, content: Buffer | null): Change {
  return {path, mode: '100644', status: content ? 'modified' : 'deleted', content,
    hash: content ? createHash('sha256').update(content).digest('hex') : null}
}
function snapshot(files: Change[] = [], baseCommit = base): CandidateSnapshot {
  return {baseCommit, files, hash: snapshotHash(baseCommit, files)}
}

test('试运行只允许指定入口，按固定提交和快照构建最小文件包', async () => {
  assert.equal(isProjectTrialEntry(entry), true)
  for (const other of ['web_ui.html', entry.toUpperCase(), './' + entry, '../' + entry, entry + '?source=1', prompt]) {
    assert.equal(isProjectTrialEntry(other), false)
  }
  const page = Buffer.from('\ufeff<h1>修改版</h1>')
  const result = await projectTrialFiles(temp.path, snapshot([change(entry, page), change('.env', Buffer.from('not allowed'))]))
  assert.deepEqual(Object.keys(result).sort(), [...files].sort())
  assert.deepEqual(Buffer.from(result[entry], 'base64'), page)
  assert.equal(Buffer.from(result[prompt], 'base64').toString(), '基准提示\n')
  assert.equal(Buffer.from(result[modules[0]], 'base64').toString(), 'pass\n')
})

test('试运行拒绝缺失、链接、删除和无效模式，允许快照补齐缺少的普通文件', async () => {
  for (const input of [snapshot([], missing), snapshot([], linked), snapshot([change(entry, null)]),
    snapshot([{...change(entry, Buffer.from('bad')), mode: '120000' as Change['mode']}])]) {
    await assert.rejects(projectTrialFiles(temp.path, input), {statusCode: 409})
  }
  const added = {...change(prompt, Buffer.from('added')), status: 'added' as const}
  const result = await projectTrialFiles(temp.path, snapshot([added], missing))
  assert.equal(Buffer.from(result[prompt], 'base64').toString(), 'added')
})

test('试运行拒绝无效编码、凭据、超限文件和被修改的快照', async () => {
  const edited = change(entry, Buffer.from('original'))
  const limit = 128 * 1024
  for (const bad of [Buffer.from([255]), Buffer.from([0]), Buffer.from('api_key = "not-a-real-key-111111"'),
    Buffer.alloc(limit + 1, 120)]) {
    await assert.rejects(projectTrialFiles(temp.path, snapshot([change(entry, bad)])), {statusCode: 409})
  }
  await assert.rejects(projectTrialFiles(temp.path, snapshot(modules.slice(0, 8).map(name => change(name, Buffer.alloc(limit, 120))))),
    {statusCode: 409})
  await assert.rejects(projectTrialFiles(temp.path, snapshot([{...edited, content: Buffer.from('modified')}])), {statusCode: 409})
  await assert.rejects(projectTrialFiles(temp.path, {...snapshot([edited]), hash: '0'.repeat(64)}), {statusCode: 409})
})
