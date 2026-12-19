import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Competition } from '../server/competition-store.ts'
import type { PreviewItem } from '../shared/preview.ts'
import type { MergePreview } from '../shared/merge.ts'
import { endingMap, readMasks, restoreEndings } from '../server/mixed-eol.ts'
import { feedbackLimit, remainingFeedback } from '../web/repair-plan.ts'
import { loadComponent } from './render-component.ts'

const { ConfirmResult, availableResults } =
  await loadComponent<typeof import('../web/result-actions.tsx')>('web/result-actions.tsx')
const { repairFields, resultEditing } = await loadComponent<typeof import('../web/repair-draft.ts')>('web/repair-draft.ts')
const { readyToConfirm, matchesPreview, resultRecord, confirmedWrite, recheckWarning } =
  await loadComponent<typeof import('../web/result-adoption.ts')>('web/result-adoption.ts')
const hash = 'c'.repeat(64)
const now = '2026-12-14T01:30:00Z'

test('单人、双人和 A/B 共用追加限制，要求或交接已满时不再提供接着改或准备修复', () => {
  const remaining = remainingFeedback({goal:'字'.repeat(11980),handoffs:[{target:'both',text:'保留现有功能'}]})
  assert.equal(remaining,0)
  for (const hasIssues of [false,true]) {
    const full = resultEditing(remaining,false,hasIssues)
    assert.equal(full.canEdit,false)
    assert.equal(full.draft,false)
    assert.match(full.notice!,/占满字数.*「修改项目」新建任务/)
    const available = resultEditing(1,false,hasIssues)
    assert.deepEqual(available,{limit:1,canEdit:true,draft:hasIssues,notice:undefined})
  }
})

test('采用之后仍可反馈新问题和创建修复任务，不占用上次的追加字数', () => {
  for (const hasIssues of [false,true]) {
    assert.deepEqual(resultEditing(0,true,hasIssues),{limit:feedbackLimit,canEdit:true,draft:hasIssues,notice:undefined})
  }
})

test('只提交当前版本和问题清单里的草稿，取消编辑或字数超限后没有可发送的请求', () => {
  const target = {mode:'competition' as const,taskId:'t',snapshotHash:hash,candidateId:'b',executionId:'run'}
  const options = {taskId:'t',projectId:'p',choice:'B',target,version:'B',items:[],remaining:2000,applied:false}
  const {identity} = repairFields(options,true)
  const edited = {identity,value:{custom:'保留我写的要求',excluded:[]}}
  const current = repairFields(options,true,edited)
  assert.equal(current.request?.feedback,edited.value.custom)
  assert.equal(current.request?.applied,undefined)
  assert.equal(repairFields(options,false,edited).request,undefined)
  assert.equal(repairFields({...options,remaining:1},true,edited).request,undefined)
  assert.equal(repairFields({...options,version:'A',choice:'A'},true,edited).request,undefined)
  const review = repairFields({...options,items:[{source:'本机检查',text:'按钮无响应',count:1}]},true,edited)
  assert.match(review.request!.feedback,/按钮无响应/)
  assert.doesNotMatch(review.request!.feedback,/保留我写的要求/)
})

test('已采用的草稿只在项目和提交都能核对时生成修复请求，标题不带手写反馈', () => {
  const target = {mode:'pair' as const,taskId:'t',snapshotHash:hash,candidateId:'a',executionId:'run'}
  const options = {taskId:'t',projectId:'p',choice:'A',target,version:'merged',items:[],remaining:0,applied:true,
    mergeCommit:'a'.repeat(40)}
  const {identity} = repairFields(options,true)
  const edited = {identity,value:{custom:'我的个人反馈',excluded:[]}}
  const {request} = repairFields(options,true,edited)
  assert.equal(request?.feedback,edited.value.custom)
  assert.deepEqual(request?.applied,{title:'修复 · 方案 A 的问题',mergeCommit:options.mergeCommit})
  for (const change of [{projectId:undefined},{mergeCommit:null},{target:undefined},{choice:undefined}]) {
    assert.equal(repairFields({...options,...change},true,edited).request,undefined)
  }
})

test('采用预览绑定方案、文件和原提交，撤销按已采用的提交核对，失效预览不能确认', () => {
  const target = {mode:'competition' as const,taskId:'t',snapshotHash:hash,candidateId:'c',executionId:'run'}
  const plan:MergePreview = {
    id:'ticket',operation:'merge',choice:'B',snapshotHash:hash,reviewId:'result:competition:c',
    head:'a'.repeat(40),baseCommit:'a'.repeat(40),branch:'main',expiresAt:now,conflicts:[],
    files:[{path:'new.txt',status:'added',before:null,after:{mode:'100644',sha256:hash,size:1},patch:'+x'}],
  }
  assert.equal(matchesPreview(plan,'B',target,{}),true)
  for (const change of [{choice:'A'},{snapshotHash:'other'},{reviewId:'result:pair:c'},{head:'b'.repeat(40)}]) {
    assert.equal(matchesPreview({...plan,...change},'B',target,{}),false)
  }
  const receipt = {status:'merged' as const,mergeCommit:'b'.repeat(40),rollbackCommit:null,pendingCommit:null}
  assert.equal(matchesPreview(plan,'B',target,{receipt}),false)
  const undo = {...plan,operation:'rollback' as const,head:receipt.mergeCommit}
  assert.equal(matchesPreview(undo,'B',target,{receipt}),true)
  assert.equal(matchesPreview({...undo,head:plan.head},'B',target,{receipt}),false)
  const expires = Date.parse(now)
  assert.equal(readyToConfirm(plan,expires-1),true)
  assert.equal(readyToConfirm(plan,expires),false)
  for (const change of [{id:null},{files:[]},{conflicts:['冲突']},{expiresAt:null}]) {
    assert.equal(readyToConfirm({...plan,...change},expires-1),false)
  }
})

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
  projectReport?: Parameters<typeof ConfirmResult>[0]['projectReport'], pageCheck?: Parameters<typeof ConfirmResult>[0]['pageCheck'],
  trialIssue=false, webpage?: Parameters<typeof ConfirmResult>[0]['webpage'],
  scope?:Pick<Parameters<typeof ConfirmResult>[0],'verified'|'verdict'|'confirming'>) {
  const preview: MergePreview = {
    id: 'ticket', choice: 'B', reviewId: 'trial', operation: 'merge', snapshotHash: hash, baseCommit: 'a'.repeat(40),
    expiresAt: new Date(Date.now() + 20000).toISOString(), head: 'b'.repeat(40), branch: 'main', conflicts: [],
    files: [{path:'old.txt', status:'deleted', patch:'-old', before:{size:4,mode:'100644',sha256:hash},after:null}],
    ...overrides
  }
  const stop = () => assert.fail('首屏不能执行操作')
  return renderToStaticMarkup(createElement(ConfirmResult, {preview, busy:false, incomplete, projectReport, pageCheck, trialIssue, webpage,
    close:stop, confirm:stop, retry:stop, ...scope}))
}

test('确认页保留检查的覆盖范围。文件核对和上一次的检查都不算本次功能验收', () => {
  const show = (verified:boolean, undo = false) => render({operation:undo ? 'rollback' : 'merge'},false,
    undefined,undefined,false,undefined,{verified,verdict:{tone:'neutral',headline:'文件检查通过',detail:'还没试过功能。',repair:[]}})
  assert.match(show(false), /这次还没重新验收.*不代表功能都能用.*文件检查通过.*还没试过功能.*查看撤销范围/s)
  assert.match(show(true), /文件检查通过.*还没试过功能/)
  assert.doesNotMatch(show(true), /还没重新验收|试过的功能正常/)
  assert.doesNotMatch(show(false,true), /还没重新验收|文件检查通过|查看撤销范围/)
})

test('只接受当前任务的采用和撤销记录，中断时不能猜测选择，副本移走后仍能读取凭据', () => {
  const target = {mode:'competition' as const,taskId:'t',snapshotHash:hash,candidateId:'c',executionId:'run'}
  const receipt = {status:'merged' as const,mergeCommit:'a'.repeat(40),rollbackCommit:null,pendingCommit:null}
  const applied = {choice:'B',target,receipt}
  const rolled = {...applied,receipt:{...receipt,status:'rolled_back' as const,rollbackCommit:'b'.repeat(40)}}
  const interrupted = {...receipt,status:'interrupted' as const}
  for (const good of [{},applied,rolled]) assert.deepEqual(resultRecord(good,'t'),good)
  assert.deepEqual(resultRecord({...applied,receipt:interrupted},'t'),{receipt:interrupted})
  assert.throws(() => resultRecord(applied,'other'))
  for (const bad of [{receipt},{target},{...applied,choice:'C'},{...applied,target:{...target,mode:'pair' as const}},
    {...applied,target:{...target,snapshotHash:'过期'}},{...applied,receipt:{...receipt,mergeCommit:'a'}},
    {...applied,receipt:{...receipt,pendingCommit:'b'.repeat(40)}},{...applied,receipt:{...receipt,rollbackCommit:'b'.repeat(40)}},
    {...rolled,receipt:{...rolled.receipt,rollbackCommit:receipt.mergeCommit}},
    {...applied,receipt:{...receipt,mergeCommit:null}},{...rolled,receipt:{...rolled.receipt,rollbackCommit:null}}])
    assert.throws(() => resultRecord(bad,'t'))
})

test('提交回应丢失后，只认领同一任务、执行和文件的采用记录，读到空记录或另一版仍提示核对',()=>{
  const target = {mode:'competition' as const,taskId:'t',snapshotHash:hash,candidateId:'c',executionId:'run'}
  const request = {operation:'merge' as const,choice:'B',target,head:'0'.repeat(40)}
  const receipt = {status:'merged' as const,mergeCommit:'a'.repeat(40),rollbackCommit:null,pendingCommit:null}
  const saved = resultRecord({choice:'B',target,receipt},'t')
  assert.equal(confirmedWrite(saved,request),true)
  assert.equal(recheckWarning(saved,request),'')
  assert.equal(recheckWarning(saved,{...request,rejection:'预览已过期'}),'')
  assert.match(recheckWarning({},{...request,rejection:'预览已过期'}),/预览已过期.*没查到/)
  assert.match(recheckWarning({},request),/没查到.*不会重复提交/)
  for (const mismatch of [{choice:'A'},{receipt:{...receipt,mergeCommit:request.head}},
    ...[{taskId:'another'},{executionId:'new'},{candidateId:'other'},{snapshotHash:'f'.repeat(64)}].map(change=>({target:{...target,...change}}))]) {
    assert.equal(confirmedWrite({...saved,...mismatch},request),false)
    assert.match(recheckWarning({...saved,...mismatch},request),/不一致/)
  }
  const interrupted = resultRecord({receipt:{...receipt,status:'interrupted'}},'t')
  assert.equal(confirmedWrite(interrupted,request),false)
  assert.equal(recheckWarning(interrupted,request),'')
})

test('撤销回应丢失后，必须核对当时的采用提交，不能把仍在的采用记录当作撤销成功',()=>{
  const target = {mode:'pair' as const,taskId:'t',snapshotHash:hash,candidateId:'c',executionId:'run'}
  const request = {operation:'rollback' as const,choice:'A',target,head:'1'.repeat(64)}
  const receipt = {status:'merged' as const,mergeCommit:request.head,rollbackCommit:null,pendingCommit:null}
  const prior = resultRecord({choice:'A',target,receipt},'t')
  const restored = resultRecord({...prior,receipt:{...receipt,status:'rolled_back',rollbackCommit:'2'.repeat(64)}},'t')
  assert.equal(confirmedWrite(restored,request),true)
  assert.equal(recheckWarning(restored,request),'')
  assert.equal(confirmedWrite(prior,request),false)
  assert.match(recheckWarning(prior,request),/暂时没查到这次撤销/)
  assert.match(recheckWarning({...prior,target:{...target,executionId:'other'}},request),/不一致/)
  assert.match(recheckWarning(restored,{...request,head:'3'.repeat(64)}),/不一致/)
})

test('采用时单独提醒网页问题，不覆盖试用和补测提醒，不影响撤销', () => {
  const shown = render({},true,undefined,undefined,true,'issue')
  assert.match(shown,/试用方案 B 时发现了问题.*网页操作还需要核实.*项目测试可能没跑全/s)
  assert.match(render({},false,undefined,undefined,false,'mismatch'),/网页检查和当前版本对不上/)
  assert.doesNotMatch(render({operation:'rollback'},false,undefined,undefined,false,'issue'),/网页操作还需要核实/)
})

test('采用前提醒试用问题，不覆盖项目测试提醒，撤销时不显示副本的试用问题', () => {
  const html = render({},true,undefined,undefined,true)
  assert.match(html,/试用方案 B 时发现了问题.*项目测试可能没跑全.*disabled="">确认修改原项目/s)
  assert.doesNotMatch(render({operation:'rollback'},true,undefined,undefined,true),/试用方案/)
})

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
  for (const html of [render({conflicts:['有新编辑']}), render({files:[]}), render({id:null}), render({expiresAt:now}),
    render({expiresAt:'invalid'}),render({expiresAt:null})]) {
    assert.match(html,/重新核对/)
    assert.doesNotMatch(html,/type="checkbox"|确认修改原项目/)
  }
})

test('原项目已有修改时说明如何处理，不能把局部清单当作可执行的撤销计划',()=>{
  const blocked = render({operation:'rollback',id:null,conflicts:['目标 HEAD 已改变，当前为 '+'c'.repeat(40)+'。']})
  assert.match(blocked,/暂时无法撤销这次修改/)
  assert.match(blocked,/原项目的版本已变化.*保留.*查看原因.*目标 HEAD 已改变/)
  assert.doesNotMatch(blocked,/old.txt|本次涉及|确认后会在本机|确认撤销这次修改|同意撤销/)
  const dirty = render({id:null,conflicts:['项目存在未提交修改，请先处理这些文件：demo.js']})
  assert.match(dirty,/还没提交的修改.*重新核对/)
  assert.doesNotMatch(dirty,/现在还没改文件.*想恢复时|确认修改原项目/)
})

test('已经点了确认时只显示处理进度，不再声称文件还没改，也不会提示再次提交',()=>{
  for (const operation of ['merge','rollback'] as const) {
    const html = render({operation,expiresAt:now},false,undefined,undefined,false,undefined,{confirming:true})
    assert.match(html,operation==='merge' ? /正在处理方案 B/ : /正在处理撤销请求/)
    assert.doesNotMatch(html,/现在还没改文件|请再核对|<button|checkbox|已经撤销|已用到原项目/)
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
