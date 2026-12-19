import assert from 'node:assert/strict'
import {test} from 'node:test'
import {linePatch, textLines} from '../server/competition-diff.ts'
import {fileChanges, parsePatch, type ChangedFile} from '../web/file-changes.ts'

const file = (patch:string):ChangedFile => ({path:'任务.txt',status:'modified',patch})

test('复用实际保存的差异，按连续改动分组，两个版本的行号独立前进', () => {
  const gap = '保持原样\n'.repeat(9)
  const lines = (value:string) => textLines(Buffer.from(value))!
  const patch = linePatch(lines('标题\n旧版\n说明\n末尾\n'+gap+'原文\n'),
    lines('标题\n新版\n新增\n说明\n'+gap+'替换\n'),'任务.txt','modified')
  const {blocks} = fileChanges(file(patch))
  assert.deepEqual(blocks.map(({before,after})=>[before.line,before.lines,after.line,after.lines]),[
    [2,['旧版'],2,['新版','新增']], [4,['末尾'],5,[]], [14,['原文'],14,['替换']],
  ])
  assert.equal(parsePatch(patch).added,3)
  assert.equal(parsePatch(patch).removed,3)
})

test('正文中看似文件头的文字、空行和文件末尾换行状态均保留', () => {
  const patch = '--- a/任务.txt\n+++ b/任务.txt\n@@ -1 +1,2 @@\n--- 旧\n\\ No newline at end of file\n+++ 新\n+\n'
  const {blocks:[block]} = fileChanges(file(patch))
  assert.deepEqual(block.before.lines,['-- 旧'])
  assert.equal(block.before.noNewline,true)
  assert.deepEqual(block.after.lines,['++ 新',''])
  assert.ok(!block.after.noNewline)
})

test('整份新增、删除以及同一区块中的局部新增不生成虚构的原文', () => {
  const add = fileChanges({...file('@@ -0,0 +1 @@\n+新文件'),status:'added'})
  const del = fileChanges({...file('@@ -1 +0,0 @@\n-旧文件'),status:'deleted'})
  assert.deepEqual(add.blocks[0].before.lines,[])
  assert.deepEqual(del.blocks[0].after.lines,[])
  const part = fileChanges(file('@@ -1 +1,2 @@\n 标题\n+新增'))
  assert.deepEqual(part.blocks[0].after.lines,['新增'])
  assert.equal(part.blocks[0].after.line,2)
})

test('截断、范围不符、缺失与特殊文件只提供说明，拒绝把未知文本当成对照', () => {
  for (const entry of [
    {...file('@@ -1 +1 @@\n-旧\n+新'),truncated:true}, file('@@ -1,3 +1 @@\n-旧\n+新'),
    file('@@ -1 +1 @@\n-旧\n+新\n多余的文本'), file('@@ -0 +1 @@\n-旧\n+新'),
    file('@@ -1 +1 @@\n-旧\n+新\n@@ -2 +2 @@\n-旧'), file('@@ -1 +1 @@\n 原样'),
    file('@@ -3 +3 @@\n-A\n+B\n@@ -1 +1 @@\n-C\n+D'),
    {...file('@@ -1 +1 @@\n-旧\n+新'),status:'added' as const},
    file('不可信内容'), file('不可信内容\n@@ -1 +1 @@\n-旧\n+新'), file('二进制或非 UTF-8 文件，仅展示路径。'),
    file('链接、目录、硬链接或其他特殊文件，仅展示路径。'), file('空文件。'), {...file(''),patch:undefined},
  ]) {
    const {blocks,reason} = fileChanges(entry)
    assert.deepEqual(blocks,[])
    assert.ok(reason && !reason.includes('不可信内容'))
  }
})
