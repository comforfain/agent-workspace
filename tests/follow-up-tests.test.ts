import assert from 'node:assert/strict'
import {mkdtempDisposable, readdir, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {readPreviousTests} from '../server/follow-up-tests.ts'
import {pageTestStore} from '../server/page-tests.ts'
import {projectTestStore} from '../server/project-test-store.ts'

const input = {id:'old', slot:'B', snapshotHash:'b'.repeat(64)}
const key = 'old/B'
const checkedAt = '2026-12-01T00:00:00.000Z'
const python = {total:128, failed:3, skipped:0, files:2, checkedAt}
const page = {progress:'pass', staleList:'fail', checkedAt} as const
const plan = async () => ({version:input.snapshotHash, extra:0})

test('接着改只查看原任务所选版本的补测记录，无记录时不查看项目文件', async t => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-follow-up-'))
  const prepare = t.mock.fn(async () => {throw Error('不应准备补测材料')})
  const read = t.mock.fn(async () => ({version:input.snapshotHash, extra:2, prepare}))
  const latest = () => readPreviousTests(temp.path, input, read, read)
  assert.deepEqual(await latest(), {})
  const projects = projectTestStore(temp.path)
  projects.save('old/A',input.snapshotHash,python)
  pageTestStore(temp.path).save('other/B',input.snapshotHash,page)
  assert.deepEqual(await latest(), {})
  assert.equal(read.mock.callCount(),0)
  projects.save(key,input.snapshotHash,python)
  assert.deepEqual(await latest(), {python:3})
  assert.equal(read.mock.callCount(),1)
  assert.deepEqual(read.mock.calls[0].arguments,[input])
  assert.equal(prepare.mock.callCount(),0)
})

test('只保留明确失败的补测项目，跳过和未知结果提示没有查全', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-follow-up-'))
  const projects = projectTestStore(temp.path)
  const pages = pageTestStore(temp.path)
  const latest = () => readPreviousTests(temp.path,input,plan,plan)
  projects.save(key,input.snapshotHash,python)
  pages.save(key,input.snapshotHash,page)
  assert.deepEqual(await latest(),{python:3,staleList:true})
  projects.save(key,input.snapshotHash,{...python,failed:0,skipped:1})
  pages.save(key,input.snapshotHash,{...page,progress:'fail',staleList:'pass'})
  assert.deepEqual(await latest(),{progress:true,incomplete:true})
  projects.save(key,input.snapshotHash,{...python,failed:0})
  pages.save(key,input.snapshotHash,{...page,progress:'unknown'})
  assert.deepEqual(await latest(),{staleList:true,incomplete:true})
  pages.save(key,input.snapshotHash,{...page,staleList:'pass'})
  assert.deepEqual(await latest(),{})
})

test('版本失效、计划被阻止或测试中断时不沿用旧数字，也不影响另一类补测', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-follow-up-'))
  const projects = projectTestStore(temp.path)
  const pages = pageTestStore(temp.path)
  projects.save(key,'earlier',python)
  pages.save(key,input.snapshotHash,page)
  assert.deepEqual(await readPreviousTests(temp.path,input,plan,plan),{staleList:true,incomplete:true})
  projects.save(key,input.snapshotHash,python)
  assert.deepEqual(await readPreviousTests(temp.path,input,plan,async () => undefined),{python:3,incomplete:true})
  pages.save(key,input.snapshotHash)
  const blocked = async () => {throw Error('无法核对项目')}
  assert.deepEqual(await readPreviousTests(temp.path,input,blocked,plan),{incomplete:true})
  assert.deepEqual(await readPreviousTests(temp.path,input,plan,plan),{python:3,incomplete:true})
})

test('损坏、数字越界或脚本检查值异常时不把旧报告当作失败证据', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-follow-up-'))
  const projects = projectTestStore(temp.path)
  const pages = pageTestStore(temp.path)
  projects.save(key,input.snapshotHash,{...python,failed:129})
  pages.save(key,input.snapshotHash,page)
  const dir = join(temp.path,'page-tests')
  const file = join(dir,(await readdir(dir))[0])
  for (const data of ['{',JSON.stringify({version:input.snapshotHash,report:{...page,progress:'error'}})]) {
    await writeFile(file,data)
    assert.deepEqual(await readPreviousTests(temp.path,input,plan,plan),{incomplete:true})
  }
})
