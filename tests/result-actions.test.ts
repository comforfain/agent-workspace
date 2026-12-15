import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition } from '../server/competition-store.ts'
import type { PreviewItem } from '../shared/preview.ts'
import type { MergePreview } from '../shared/merge.ts'
import { endingMap, readMasks, restoreEndings } from '../server/mixed-eol.ts'
import { loadComponent } from './render-component.ts'

const { ConfirmResult, availableResults } = await loadComponent<typeof import('../web/result-actions.tsx')>('web/result-actions.tsx')
const hash = 'c'.repeat(64)
const now = '2026-12-14T01:30:00Z'

test('对比只有一版完成时只提供这一版，旧执行、未完成和已有检查记录不能直接应用', () => {
  const items: PreviewItem[] = ['A', 'B'].map(slot => ({
    slot, candidateId: slot, executionId: 'run-' + slot, snapshotHash: hash, error: '没有网页'
  }))
  const record = {taskId: 'task', finishedAt: now, candidates: items.map(item => ({
    id: item.slot, slot: item.slot, executions: [{id: item.executionId, finishedAt: now,
      status: item.slot === 'A' ? 'failed' : 'succeeded', files: [{path: 'a.txt'}]}]
  }))} as unknown as Competition
  assert.deepEqual(availableResults(record, items), [{slot: 'B', target: {
    taskId: 'task', candidateId: 'B', executionId: 'run-B', snapshotHash: hash, mode: 'competition'
  }}])
  assert.deepEqual(availableResults(record, [{...items[1], executionId:'stale'}]), [])
  assert.deepEqual(availableResults(record, [{...items[1], snapshotHash: undefined, error:'文件变了'}]), [])
  assert.deepEqual(availableResults({...record, finishedAt: null}, items), [])
  assert.deepEqual(availableResults({...record, history: [{id:'run', finishedAt:now, suiteHash:hash, legacy:false}]}, items), [])
})

function render(overrides: Partial<MergePreview> = {}, incomplete = false,
  projectReport?: Parameters<typeof ConfirmResult>[0]['projectReport'], pageCheck?: Parameters<typeof ConfirmResult>[0]['pageCheck']) {
  const preview: MergePreview = {
    id: 'ticket', choice: 'B', reviewId: 'trial', operation: 'merge', snapshotHash: hash, baseCommit: 'a'.repeat(40),
    expiresAt: new Date(Date.now() + 20000).toISOString(), head: 'b'.repeat(40), branch: 'main', conflicts: [],
    files: [{path:'old.txt', status:'deleted', patch:'-old', before:{size:4,mode:'100644',sha256:hash},after:null}],
    ...overrides
  }
  const stop = () => assert.fail('首屏不能执行操作')
  return renderToStaticMarkup(createElement(ConfirmResult, {preview, busy:false, incomplete, projectReport, pageCheck,
    close:stop, confirm:stop, retry:stop}))
}

test('使用方案之前说明项目测试可能没跑全，撤销时不重复提示', () => {
  assert.match(render({operation:'merge'}, true), /项目测试可能没跑全/)
  assert.doesNotMatch(render({operation:'rollback'}, true), /项目测试可能没跑全/)
})

test('使用前保留失败和跳过的补测提示，补测成功后不再要求重测', () => {
  const report = {total:128, failed:0, skipped:0, files:13, checkedAt:now}
  assert.match(render({},false,{...report,failed:1}), /项目补测还有没通过/)
  assert.match(render({},false,{...report,skipped:1}), /跳过了部分测试/)
  assert.doesNotMatch(render({},false,report), /建议先补测|没通过|跳过/)
  assert.doesNotMatch(render({operation:'rollback'},false,{...report,failed:1}), /项目补测/)
})

test('Python 通过仍提醒网页脚本失败或未测完，撤销时不重复提示', () => {
  const python = {total:128, failed:0, skipped:0, files:13, checkedAt:now}
  assert.match(render({},false,python,'fail'), /网页脚本检查没通过/)
  assert.match(render({},false,python,'unknown'), /网页脚本还没检查完/)
  assert.match(render({},false,python,'unchecked'), /网页脚本还没检查完/)
  assert.doesNotMatch(render({},false,python,'pass'), /网页脚本还没|没通过/)
  assert.doesNotMatch(render({operation:'rollback'},false,python,'fail'), /网页脚本/)
})

test('使用或撤销都要用户勾选，明确说明会删除几个文件和保留旧版', () => {
  for (const operation of ['merge', 'rollback'] as const) {
    const html = render({operation})
    assert.match(html,/现在还没改文件.*之前的版本也会保留.*不会上传/)
    assert.match(html,/old.txt.*包括删除上面标出的 1 个文件/)
    assert.match(html,/type="checkbox"/)
    assert.match(html,/disabled="">确认(?:修改原项目|撤销这次修改)/)
    assert.doesNotMatch(html,/checked=""/)
  }
})

test('有冲突、无可改文件或确认过期都不能继续写入', () => {
  for (const html of [render({conflicts:['有新编辑']}), render({files:[]}), render({id:null}), render({expiresAt:now})]) {
    assert.match(html,/重新核对/)
    assert.doesNotMatch(html,/type="checkbox"|确认修改原项目/)
  }
})

test('混合换行只记录 CR 的位置，拒绝越界、损坏及不对应的还原记录', () => {
  const raw = Buffer.from('第一行\r\n第二行\n第三行\r\n')
  const encoded = endingMap(raw)
  const lf = Buffer.from(raw.toString().replaceAll('\r\n','\n'))
  assert.deepEqual(restoreEndings(lf, encoded),raw)
  assert.throws(() => restoreEndings(Buffer.alloc(lf.length, 65), encoded))
  assert.throws(() => restoreEndings(lf,'broken'))
  assert.throws(() => readMasks('mixed:' + hash + ':' + encoded, 2))
  assert.throws(() => readMasks('mixed:' + hash + ':' + 'x'.repeat(8193), 1))
})
