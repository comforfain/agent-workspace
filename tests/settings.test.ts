import assert from 'node:assert/strict'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readCodexModel } from '../server/settings.ts'

test('工作台模型配置支持原生默认值、Windows BOM 与显式覆盖', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-settings-'))
  const path = join(dir, 'codex-model.json')
  t.after(async () => { await unlink(path); await rmdir(dir) })
  assert.equal(await readCodexModel(dir), undefined)
  await writeFile(path, 'null')
  assert.equal(await readCodexModel(dir), undefined)
  await writeFile(path, '\uFEFF{"model":"sample","reasoningEffort":"low"}')
  assert.deepEqual(await readCodexModel(dir), { model: 'sample', reasoningEffort: 'low' })
  await writeFile(path, '{"model":"sample"}')
  assert.deepEqual(await readCodexModel(dir), { model: 'sample' })
  await writeFile(path, '{"model": "--wrong"}')
  await assert.rejects(readCodexModel(dir), /model 必须/)
  await writeFile(path, '{"model":"sample","reasoningEffort":42}')
  await assert.rejects(readCodexModel(dir), /reasoningEffort/)
  await writeFile(path, '{')
  await assert.rejects(readCodexModel(dir), /JSON 语法/)
})
