import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {MergeFile, MergePreview} from '../shared/merge.ts'
import {loadComponent} from './render-component.ts'

const {ConfirmationImpact} = await loadComponent<typeof import('../web/confirmation-impact.tsx')>('web/confirmation-impact.tsx')
const version = {sha256:'a'.repeat(64),size:32,mode:'100644'}
function entry(path:string,status:MergeFile['status']):MergeFile {
  return {path,status,patch:'private patch',before:status === 'added' ? null : version,
    after:status === 'deleted' ? null : {...version,sha256:'b'.repeat(64)}}
}
const files = [entry('removed.txt','added'),entry('changed.ts','modified'),entry('changed.css','modified'),
  entry('one/items.ts','deleted'),entry('two/items.ts','deleted'),entry('third.ts','deleted')]

function render(fields:Partial<MergePreview> = {}) {
  const preview:MergePreview = {id:'preview',operation:'merge',expiresAt:'2099-01-01T00:00:00Z',
    reviewId:'review',snapshotHash:version.sha256,head:'b'.repeat(40),branch:'main',choice:'B',
    baseCommit:'a'.repeat(40),conflicts:[],files,...fields}
  return renderToStaticMarkup(createElement(ConfirmationImpact,{preview}))
}

test('采用摘要按预览的实际动作计数，不展示差异或重复确认按钮', () => {
  const summary = render()
  assert.match(summary,/新增 1 个文件，修改 2 个已有文件，删除 3 个文件/)
  assert.match(summary,/现在还没改文件.*再核对项目版本和文件.*核对一致才会.*之前的版本也会保留.*不会上传/)
  assert.doesNotMatch(summary,/<button|<input|<details|private patch|removed\.txt|随时撤销|已写入/)
  const one = render({files:[files[1]]})
  assert.match(one,/预计修改 1 个已有文件/)
  assert.doesNotMatch(one,/新增|删除| 0 个/)
})

test('撤销只移除采用时新增的文件，同名文件带相对目录，超过两条提示剩余数', () => {
  const summary = render({operation:'rollback'})
  assert.match(summary,/只撤销这次采用.*找回当时删除的 1 个文件.*把 2 个文件改回采用前.*移除当时新增的 3 个文件/)
  assert.match(summary,/要移除的文件.*one\/items\.ts.*two\/items\.ts.*另有 1 个.*删除/)
  assert.match(summary,/现在还没改文件.*之前的版本也会保留.*不会上传/)
  assert.doesNotMatch(summary,/third\.ts|changed\.ts|removed\.txt|已撤销|随时|一定|private patch/)
})

test('只有恢复的文件时没有删除提示，删除名称作为文本展示', () => {
  const restored = render({operation:'rollback',files:[files[0]]})
  assert.match(restored,/预计找回当时删除的 1 个文件/)
  assert.doesNotMatch(restored,/移除|改回| 0 个/)
  const removed = render({operation:'rollback',files:[entry('<tag>.txt','deleted')]})
  assert.match(removed,/移除当时新增的 1 个文件.*&lt;tag&gt;\.txt/)
  assert.doesNotMatch(removed,/<tag>|找回|另有/)
})

test('有冲突、没有有效确认编号或空预览时，不把局部清单当成最终范围', () => {
  for (const fields of [{conflicts:['private conflict']},{id:null},{files:[]},{files:[],conflicts:['changed']}]) {
    const summary = render({operation:'rollback',...fields})
    assert.match(summary,/现在还没改文件/)
    assert.doesNotMatch(summary,/预计|移除|找回|改回|保存新版本|private|items\.ts|<button|<input/)
  }
})
