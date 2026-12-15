import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { readCodexCatalog } from '../server/model-catalog.ts'

async function cacheFixture(t: TestContext) {
  const parent = tmpdir()
  const home = await mkdtemp(join(parent, 'codex-catalog-'))
  t.after(async () => {
    if (dirname(home) !== parent || !basename(home).startsWith('codex-catalog-')) throw new Error('测试目录异常')
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  })
  return { read: () => readCodexCatalog(home), write: (value: string | Buffer) => writeFile(join(home, 'models_cache.json'), value) }
}

test('离线模型目录只显示可列出的合法 ID，去重常规档位并保留模型顺序', async t => {
  const { read, write } = await cacheFixture(t)
  const entry = (slug: unknown, visibility: unknown, ...levels: unknown[]) => ({
    slug, visibility, supported_reasoning_levels: levels.map(effort => ({ effort, description: '不返回说明' })),
    instructions: '不返回其他字段',
  })
  await write('\ufeff' + JSON.stringify({ models: [
    null, entry('hidden', 'hide', 'low'), entry('other', 'unknown'), entry('missing', undefined), entry('listed', true),
    entry('--invalid', 'list'), entry('contains space', 'list'), entry(123, 'list'), entry('x'.repeat(161), 'list'),
    entry('z:provider/test-1.2', 'list', 'high', 'low', 'high', 'max', 'ultra', 'persistent', 'minimal', 23, null),
    entry('a', 'list', 'medium'), entry('a', 'hide', 'max'), entry('z:provider/test-1.2', 'list', 'xhigh', 'medium'),
    { slug: 'default', visibility: 'list' },
    { slug: 'no-levels', visibility: 'list', supported_reasoning_levels: [null, 'high', { effort: 'HIGH' }] },
  ] }))
  assert.deepEqual(await read(), [
    { model: 'z:provider/test-1.2', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { model: 'a', efforts: ['medium'] },
    { model: 'default', efforts: [] },
    { model: 'no-levels', efforts: [] },
  ])
})

test('目录缺失、异常、超限时回退为空，后续读取可以恢复', async t => {
  const { read, write } = await cacheFixture(t)
  assert.deepEqual(await read(), [])
  const valid = '{"models":[{"slug":"sample","visibility":"list"}]}'
  for (const text of ['', '{', 'null', '[]', '{"models":{}}', Buffer.from([0xff]), valid.padEnd(8 * 1024 * 1024 + 1)]) {
    await write(text)
    assert.deepEqual(await read(), [])
  }
  await write(valid)
  assert.deepEqual(await read(), [{ model: 'sample', efforts: [] }])
})
