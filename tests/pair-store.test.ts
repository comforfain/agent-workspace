import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {pairStore} from '../server/pair-store.ts'
import {pairSaveConflict, type PairRun} from '../shared/pair.ts'

function fixture(root:string) {
  const store = pairStore(root)
  const writer = {agentId:'fixture',model:null,reasoningEffort:null}
  const run:PairRun = {taskId:randomUUID(),id:randomUUID(),stage:'writing',writer,reviewer:writer,
    startedAt:new Date().toISOString(),rounds:[]}
  store.save(run,true)
  const dir = join(root,'pairs',run.taskId)
  const path = join(dir,'run.json')
  const result:PairRun = {...run,stage:'cancelled',finishedAt:new Date().toISOString()}
  return {store,dir,path,result,original:fs.readFileSync(path,'utf8')}
}

test('首次收尾和补存都核对原始字节，连只改了排版的原记录也保留', () => {
  using temp = fs.mkdtempDisposableSync(join(tmpdir(),'aw-pair-drift-'))
  const {store,dir,path,result,original} = fixture(temp.path)
  const edited = JSON.stringify(JSON.parse(original),null,2)
  fs.writeFileSync(path,edited)
  assert.throws(() => store.finish(result))
  assert.equal(store.get(result.taskId)?.saveConflict,true)
  assert.equal(fs.readFileSync(path,'utf8'),edited)
  assert.deepEqual(fs.readdirSync(dir),['run.json'])
  fs.writeFileSync(path,original)
  assert.deepEqual(store.get(result.taskId),result)
})

test('补存写到一半原记录被替换时不提交，恢复后仍保存同一轮', t => {
  using temp = fs.mkdtempDisposableSync(join(tmpdir(),'aw-pair-save-'))
  const {store,dir,path,result,original} = fixture(temp.path)
  const flush = fs.fsyncSync
  let attempts = 0
  const hook = t.mock.method(fs,'fsyncSync',(fd:number) => {
    attempts++
    if (attempts === 1) throw new Error('模拟磁盘满')
    flush(fd)
    if (attempts === 2) fs.writeFileSync(path,'已被其他操作替换')
  })
  syncBuiltinESMExports()
  t.after(() => {hook.mock.restore(); syncBuiltinESMExports()})
  assert.throws(() => store.finish(result), /模拟磁盘满/)
  assert.equal(store.get(result.taskId,true)?.stage,'writing')
  assert.equal(attempts,1)
  assert.equal(store.get(result.taskId)?.error,pairSaveConflict)
  assert.equal(fs.readFileSync(path,'utf8'),'已被其他操作替换')
  assert.deepEqual(fs.readdirSync(dir),['run.json'])
  assert.equal(store.get(result.taskId)?.saveConflict,true)
  assert.equal(attempts,2)
  fs.writeFileSync(path,original)
  assert.deepEqual(store.get(result.taskId),result)
  assert.deepEqual(pairStore(temp.path).get(result.taskId),result)
})

test('重命名失败时不清理被外部替换的同名临时文件', t => {
  using temp = fs.mkdtempDisposableSync(join(tmpdir(),'aw-pair-owner-'))
  const {store,dir,path,result,original} = fixture(temp.path)
  const rename = fs.renameSync
  let replaced = ''
  const hook = t.mock.method(fs,'renameSync',(from:fs.PathLike,to:fs.PathLike) => {
    if (to !== path) return rename(from,to)
    replaced = String(from)
    rename(from,join(dir,'moved'))
    fs.writeFileSync(replaced,'其他文件')
    throw new Error('模拟重命名失败')
  })
  syncBuiltinESMExports()
  t.after(() => {hook.mock.restore(); syncBuiltinESMExports()})
  assert.throws(() => store.finish(result),/模拟重命名失败/)
  assert.equal(fs.readFileSync(replaced,'utf8'),'其他文件')
  assert.equal(fs.readFileSync(path,'utf8'),original)
})
