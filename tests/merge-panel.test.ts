import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition, Review } from '../server/competition-store.ts'
import type { AcceptanceRun } from '../shared/acceptance.ts'
import type { MergeReceipt } from '../shared/merge.ts'
import { loadComponent } from './render-component.ts'

const { MergePanel } = await loadComponent<typeof import('../web/merge.tsx')>('web/merge.tsx')
const now = '2026-12-12T12:30:00Z'
const selected: Review = {
  id: 'review', runId: 'verified', choice: 'B', reviewedAt: now, candidateId: 'candidate-b',
  snapshotId: 'snapshot-b', snapshotHash: 'f'.repeat(64), targetBranch: 'feature/shared', targetHead: 'a'.repeat(40),
}
const merged: MergeReceipt = { status: 'merged', mergeCommit: 'b'.repeat(40), rollbackCommit: null, pendingCommit: null }

function render(review?: Review, merge?: MergeReceipt, disabled = false, acceptance?: AcceptanceRun) {
  const competition: Competition = {
    id: 'round', taskId: 'task', status: 'succeeded', candidates: [], lanes: [], startedAt: now, finishedAt: now,
    model: null, reasoningEffort: null, handoffRevision: null, review, merge, acceptance,
  }
  const html = renderToStaticMarkup(createElement(MergePanel, {
    competition, disabled,
    onRefresh: () => assert.fail('首屏不应请求刷新'),
    onBusy: () => assert.fail('首屏不应启动操作'),
  }))
  assert.doesNotMatch(html, /type="checkbox"|确认合并|确认回退/)
  if (html) {
    const tech = html.indexOf('<summary>技术详情</summary>')
    assert.ok(tech > 0)
    assert.doesNotMatch(html.slice(0, tech), /[a-f0-9]{40}|SHA-256|HEAD|100644|100755|快进到|文件树/)
    assert.match(html, /<details class="merge-tech"><summary>技术详情<\/summary>/)
  }
  return html
}

test('未审查、暂缓或缺少快照的任务均不显示合并面板', () => {
  assert.equal(render(), '')
  assert.equal(render({ ...selected, choice: 'defer' }), '')
  assert.equal(render({ ...selected, snapshotHash: null }), '')
})

test('已选择的候选仅提供合并预览入口，显示方案与分支并响应外层禁用状态', () => {
  const html = render(selected)
  assert.match(html, /方案 B/)
  assert.ok(html.includes(selected.targetBranch!))
  assert.match(html, /应用到本地项目/)
  assert.match(html, /不会上传代码/)
  assert.match(html, /预览不会改动文件/)
  assert.match(html, /可以在这里回退/)
  assert.match(html, /预览合并/)
  assert.doesNotMatch(html, /预览回退|<button[^>]*\bdisabled\b/)
  assert.equal(html.match(/<button\b/g)?.length, 1)
  assert.match(render(selected, undefined, true), /<button[^>]*\bdisabled\b/)
})

test('核对本地文件前显示选定方案的预计清单，回退时反向说明增删，隐藏过期清单', () => {
  const run: AcceptanceRun = {
    id: selected.runId, finishedAt: now, suiteHash: 'suite',
    suite: { modulePath: 'src/main.js', exportName: 'main', cases: [{ name: 'one', args: [], expected: 1 }] },
    lanes: [{
      candidateId: selected.candidateId!, slot: 'B', sourceHash: 'source', passed: 1, elapsedMs: 2, results: [{status: 'passed'}],
      snapshot: { id: selected.snapshotId!, hash: selected.snapshotHash!, baseCommit: selected.targetHead!, files: [
        {path: 'new.txt', status: 'added', hash: 'file', mode: '100644', size: 2},
        {path: 'old.txt', status: 'deleted', hash: null, mode: '100644', size: 0},
        {path: 'src/main.js', status: 'modified', hash: 'source', mode: '100755', size: 20},
      ] },
    }],
  }
  const forward = render(selected, undefined, false, run)
  assert.match(forward, /预计涉及 3 个文件/)
  assert.match(forward, /新增<\/span><code><bdi>new\.txt/)
  assert.match(forward, /删除<\/span><code><bdi>old\.txt/)
  assert.match(forward, /修改<\/span><code><bdi>src\/main\.js/)
  assert.match(forward, /从本地项目中移除/)
  const back = render(selected, merged, false, run)
  assert.match(back, /删除<\/span><code><bdi>new\.txt/)
  assert.match(back, /新增<\/span><code><bdi>old\.txt/)
  assert.doesNotMatch(render(selected, undefined, false, {...run, id: 'previous'}), /new\.txt|预计涉及/)
  assert.doesNotMatch(render({...selected, snapshotHash: 'another'}, undefined, false, run), /new\.txt|预计涉及/)
})

test('合并完成后仅可预览回退，回退完成后保留两个提交标识并移除操作入口', () => {
  const html = render(selected, merged)
  assert.ok(html.includes(merged.mergeCommit!))
  assert.match(html, /已合并到本地项目/)
  assert.match(html, /如果合并后没有其他改动/)
  assert.match(html, /预览回退/)
  assert.doesNotMatch(html, /预览合并/)
  assert.equal(html.match(/<button\b/g)?.length, 1)
  const rollbackCommit = 'c'.repeat(40)
  const reverted = render(selected, { ...merged, status: 'rolled_back', rollbackCommit })
  assert.ok(reverted.includes(merged.mergeCommit!))
  assert.ok(reverted.includes(rollbackCommit))
  assert.match(reverted, /已回退，原文件已恢复/)
  assert.match(reverted, /审查记录仍然保留/)
  assert.match(reverted, /可以新建任务/)
  assert.doesNotMatch(reverted, /<button\b/)
})

test('合并或回退中断后提示人工核查，显示待核查提交且不提供重试按钮', () => {
  const pendingCommit = 'd'.repeat(40)
  for (const mergeCommit of [null, merged.mergeCommit]) {
    const html = render(selected, { ...merged, status: 'interrupted', mergeCommit, pendingCommit })
    assert.match(html, /role="alert"/)
    assert.match(html, /人工核查/)
    assert.ok(html.includes(pendingCommit))
    if (mergeCommit) assert.ok(html.includes(mergeCommit))
    assert.doesNotMatch(html, /<button\b/)
  }
})

test('人工审查只为当前已通过、已保存的执行展示后续操作，并标明对应的模型', async () => {
  const { ReviewForm } = await loadComponent<typeof import('../web/review.tsx')>('web/review.tsx')
  const competition: Competition = {
    id: 'round', taskId: 'task', status: 'succeeded', lanes: [], startedAt: now, finishedAt: now,
    model: null, reasoningEffort: null, handoffRevision: null, review: selected,
    target: { branch: selected.targetBranch!, head: selected.targetHead! },
    candidates: [{ id: selected.candidateId!, slot: 'B', kind: 'implementation', path: 'work/B', branch: 'branch/B',
      executions: [{ id: 'execution-b', slot: 'B', status: 'succeeded', model: 'test-model-b', reasoningEffort: 'low',
        startedAt: now, finishedAt: now, nativeSessionId: null, summary: '', error: null, files: [], commands: [], usage: null }] }],
  }
  function review(executionId: string, legacy = false) {
    return renderToStaticMarkup(createElement(ReviewForm, {
      competition, busy: false, disabled: false, error: '', onChoose: () => assert.fail(),
      run: {
        id: selected.runId, legacy, finishedAt: now, suiteHash: 'suite',
        suite: { modulePath: 'index.mjs', exportName: 'run', cases: [{ name: 'example', args: [], expected: 1 }] },
        lanes: [{ slot: 'B', executionId, candidateId: selected.candidateId!, passed: 1, elapsedMs: 1, sourceHash: 'source',
          results: [{status: 'passed'}], snapshot: { id: selected.snapshotId!, hash: selected.snapshotHash!,
            baseCommit: selected.targetHead!, files: [{ path: 'index.mjs', mode: '100644', hash: 'source', size: 20, status: 'added' }] } }],
      },
    }, createElement(MergePanel, { competition, disabled: false, onRefresh: () => {}, onBusy: () => {} })))
  }
  assert.match(review('execution-b'), /test-model-b.*预览合并/)
  assert.doesNotMatch(review('older-execution'), /预览合并/)
  assert.doesNotMatch(review('execution-b', true), /预览合并/)
  competition.review = { ...selected, snapshotId: 'former-snapshot' }
  assert.doesNotMatch(review('execution-b'), /预览合并/)
  competition.review = undefined
  assert.doesNotMatch(review('execution-b'), /预览合并/)
})
