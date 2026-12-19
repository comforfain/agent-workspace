import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition, Review } from '../server/competition-store.ts'
import type { AcceptanceRun } from '../shared/acceptance.ts'
import type { MergePreview, MergeReceipt } from '../shared/merge.ts'
import { loadComponent } from './render-component.ts'

const { MergePanel, MergeChanges, confirmedMerge } = await loadComponent<typeof import('../web/merge.tsx')>('web/merge.tsx')
const now = '2026-12-12T12:30:00Z'
const selected: Review = {
  id: 'review', runId: 'verified', choice: 'B', reviewedAt: now, candidateId: 'candidate-b',
  snapshotId: 'snapshot-b', snapshotHash: 'f'.repeat(64), targetBranch: 'feature/shared', targetHead: 'a'.repeat(40),
}
const merged: MergeReceipt = { status: 'merged', mergeCommit: 'b'.repeat(40), rollbackCommit: null, pendingCommit: null }

function record(review?: Review, merge?: MergeReceipt, acceptance?: AcceptanceRun): Competition {
  return {
    id: 'round', taskId: 'task', status: 'succeeded', candidates: [], lanes: [], startedAt: now, finishedAt: now,
    model: null, reasoningEffort: null, handoffRevision: null, review, merge, acceptance,
  }
}

function render(review?: Review, merge?: MergeReceipt, disabled = false, acceptance?: AcceptanceRun) {
  const competition = record(review,merge,acceptance)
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
  assert.match(html, /已选定方案 B.*保存选择不会写入原项目.*勾选并确认.*应用到本地项目/)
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
  assert.match(back, /先验证效果.*需要撤销时.*撤销这次合并时，文件会这样变化.*预计涉及 3 个文件/)
  assert.match(back, /删除<\/span><code><bdi>new\.txt/)
  assert.match(back, /新增<\/span><code><bdi>old\.txt/)
  assert.doesNotMatch(render(selected, undefined, false, {...run, id: 'previous'}), /new\.txt|预计涉及/)
  assert.doesNotMatch(render({...selected, snapshotHash: 'another'}, undefined, false, run), /new\.txt|预计涉及/)
  assert.doesNotMatch(render({...selected, targetHead: 'd'.repeat(40)}, undefined, false, run), /new\.txt|预计涉及/)
})

test('合并完成后仅可预览回退，回退完成后保留两个提交标识并移除操作入口', () => {
  const html = render(selected, merged)
  assert.ok(html.includes(merged.mergeCommit!))
  assert.match(html, /已合并到本地项目/)
  assert.match(html, /在原项目里试一遍.*合并成功不代表功能已经验证/)
  assert.doesNotMatch(html, /「看效果」|这里的验收记录/)
  assert.match(html, /预览回退.*本次合并的分支.*没有新提交或未提交的改动.*核对通过后才可回退/)
  assert.match(html, /预览回退/)
  assert.doesNotMatch(html, /预览合并/)
  assert.equal(html.match(/<button\b/g)?.length, 1)
  const rollbackCommit = 'c'.repeat(40)
  const reverted = render(selected, { ...merged, status: 'rolled_back', rollbackCommit })
  assert.ok(reverted.includes(merged.mergeCommit!))
  assert.ok(reverted.includes(rollbackCommit))
  assert.match(reverted, /已回退.*回退时已恢复合并前的文件/)
  assert.match(reverted, /审查记录仍然保留.*之后的修改不在这份记录里/)
  assert.match(reverted, /可以新建任务/)
  assert.doesNotMatch(reverted, /<button\b|AI 帮你选|需要撤销时/)
})

const preview: MergePreview = {
  id:'ticket', operation:'merge', reviewId:selected.id, choice:selected.choice, snapshotHash:selected.snapshotHash!,
  branch:selected.targetBranch!, baseCommit:selected.targetHead!, head:selected.targetHead!,
  expiresAt:'2099-01-01T00:00:00Z', conflicts:[],
  files:[{path:'new.html',status:'added',before:null,after:{mode:'100644',size:10,sha256:'c'.repeat(64)},patch:'added'}],
}

test('实际预览复用文件影响提示，冲突时不把部分文件作为完整清单', () => {
  const scope = (value:MergePreview, confirming = false) => renderToStaticMarkup(createElement(MergeChanges,{
    competition:record(selected), review:selected, operation:value.operation, preview:value, confirming,
  }))
  assert.match(scope(preview),/原项目预计新增 1 个文件.*现在还没改文件.*本次涉及 1 个文件.*new\.html/)
  const undo:MergePreview = {...preview, operation:'rollback', head:merged.mergeCommit!,
    files:[{...preview.files[0], status:'deleted', before:preview.files[0].after, after:null}]}
  assert.match(scope(undo),/只撤销这次采用.*移除当时新增的 1 个文件.*撤销这次合并时.*删除.*new\.html/)
  assert.doesNotMatch(scope(undo,true),/现在还没改文件/)
  const blocked = scope({...undo,id:null,conflicts:['本地文件已变化']})
  assert.match(blocked,/还不能确定这次撤销会影响哪些文件.*暂时无法回退.*保留现有文件.*查看原因.*本地文件已变化/)
  assert.doesNotMatch(blocked,/new\.html|删除 1|预计涉及|本次涉及|确认后|type="checkbox"/)
  for (const [reason, advice] of [
    ['目标分支应为 main，当前为 other。', '分支和任务记录不一致'],
    ['目标 HEAD 已改变，当前为 main。', '原项目的版本已变化'],
    ['项目存在未提交修改，请先处理这些文件：demo.js', '还没提交的修改'],
    ['目标有未完成的 Git 操作（index.lock）。', '未完成的版本操作'],
    ['名字含有目标 HEAD 已改变.txt', '请保留现有文件'],
  ]) {
    const html = scope({...preview,id:null,conflicts:[reason]})
    assert.ok(html.includes(advice))
    assert.ok(html.indexOf('查看原因') < html.indexOf(reason))
    assert.doesNotMatch(html,/new\.html|预计涉及|本次涉及/)
  }
})

test('确认回执仅接受当前任务、执行、选择和操作方向，回退还须关联原合并提交', () => {
  const source = record(selected)
  const applied = record(selected,merged)
  const reverted = record(selected,{...merged,status:'rolled_back',rollbackCommit:'d'.repeat(40)})
  const undo = {...preview,operation:'rollback' as const,head:merged.mergeCommit!}
  assert.equal(confirmedMerge(source,preview,applied),merged)
  assert.equal(confirmedMerge(applied,undo,reverted),reverted.merge)
  assert.equal(confirmedMerge(source,preview,reverted),undefined)
  assert.equal(confirmedMerge(applied,undo,applied),undefined)
  assert.equal(confirmedMerge(applied,{...undo,head:'f'.repeat(40)},reverted),undefined)
  for (const patch of [{id:'other'},{taskId:'other'},{review:undefined},{merge:undefined},
    {merge:{...merged,pendingCommit:'e'.repeat(40)}},{merge:{...merged,mergeCommit:null}}]) {
    assert.equal(confirmedMerge(source,preview,{...applied,...patch}),undefined)
  }
  for (const patch of [{id:'other'},{runId:'other'},{choice:'A'},{targetBranch:'other'},{targetHead:'c'.repeat(40)},
    {candidateId:'other'},{snapshotHash:'e'.repeat(64)},{snapshotId:'other'}]) {
    assert.equal(confirmedMerge(source,preview,record({...selected,...patch},merged)),undefined)
  }
  const interrupted = record(selected,{...merged,status:'interrupted',pendingCommit:'a'.repeat(40)})
  assert.equal(confirmedMerge(source,preview,interrupted)?.status,'interrupted')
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
  function run(executionId: string, legacy = false): AcceptanceRun {
    return {
      id: selected.runId, legacy, finishedAt: now, suiteHash: 'suite',
      suite: { modulePath: 'index.mjs', exportName: 'run', cases: [{ name: 'example', args: [], expected: 1 }] },
      lanes: [{ slot: 'B', executionId, candidateId: selected.candidateId!, passed: 1, elapsedMs: 1, sourceHash: 'source',
        results: [{status: 'passed'}], snapshot: { id: selected.snapshotId!, hash: selected.snapshotHash!,
          baseCommit: selected.targetHead!, files: [{ path: 'index.mjs', mode: '100644', hash: 'source', size: 20, status: 'added' }] } }],
    }
  }
  function review(executionId: string, legacy = false) {
    return renderToStaticMarkup(createElement(ReviewForm, {
      competition, busy: false, disabled: false, error: '', onChoose: () => assert.fail(), run:run(executionId,legacy),
    }, createElement(MergePanel, { competition, disabled: false, onRefresh: () => {}, onBusy: () => {} })))
  }
  const after = (acceptance: AcceptanceRun) => renderToStaticMarkup(createElement(MergePanel,{
    competition:{...competition, merge:merged, acceptance}, disabled:false, onRefresh:() => {}, onBusy:() => {},
  }))
  assert.match(after(run('execution-b')), /「看效果」.*相同的输入.*原项目.*预期结果.*验收记录来自合并前的副本/)
  assert.doesNotMatch(after(run('older-execution')), /「看效果」/)
  assert.doesNotMatch(after(run('execution-b',true)), /「看效果」/)
  assert.match(review('execution-b'), /test-model-b.*预览合并/)
  assert.doesNotMatch(review('older-execution'), /预览合并/)
  assert.doesNotMatch(review('execution-b', true), /预览合并/)
  competition.review = { ...selected, snapshotId: 'former-snapshot' }
  assert.doesNotMatch(review('execution-b'), /预览合并/)
  competition.review = undefined
  assert.doesNotMatch(review('execution-b'), /预览合并/)
})
