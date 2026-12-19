import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../server/store.ts'
import { componentBundle } from '../server/component-bundle.ts'
import type { ComponentFrame, PreviewSource } from '../shared/preview.ts'
import type { WebVersions } from '../shared/web-versions.ts'
import { prepareRequest } from '../web/iteration-draft.ts'
import { component, fixture, style } from './web-fusion-fixture.ts'

const prefix = '/preview/versions'
const success = {ok: true, cancelled: false}
const assignment = {agentId: 'codex', model: 'fixture-c', reasoningEffort: 'medium'}
type TestApp = Awaited<ReturnType<typeof fixture>>['app']

// 对照两边各自渲染并点击，不能只靠服务端返回的版本标签判断是否读对了快照。
async function checkCounter(app: TestApp, page: PreviewSource, caption: string) {
  assert.ok(page.componentId)
  const url = '/api/preview/components/' + page.componentId
  const render = async (revision: number, action: null | {type: 'click'; id: number}) => {
    const response = await app.inject({method: 'POST', url, payload: {revision, action}})
    assert.equal(response.statusCode, 200, response.body)
    return response.json<ComponentFrame>()
  }
  try {
    const initial = await render(0, null)
    assert.ok(initial.html.includes(caption + ' 0'), initial.html)
    const id = Number(initial.html.match(/data-aw-click="(\d+)"/)?.[1])
    assert.ok(id > 0)
    const changed = await render(initial.revision, {type: 'click', id})
    assert.ok(changed.html.includes(caption + ' 1'), changed.html)
  } finally {
    await app.inject({method: 'POST', url: url + '/close', payload: {}})
  }
}

test('采纳、独立优化、交互对照和切回原版均保留三版快照和用户选择', {timeout: 180_000}, async t => {
  const {app, base, post, preview, input, current, plan, workspaces, writes, reads, completion, finish,
    git, head, dbPath} = await fixture(t)
  const getVersions = async () => {
    const response = await app.inject(base + prefix)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<{versions: WebVersions}>().versions
  }
  const finished = async () => {
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      const versions = await getVersions()
      if (versions.iterations.at(-1)?.finishedAt) return versions
      await delay(100)
    }
    throw new Error('等待网页优化结束超时')
  }
  const write = async (number: number) => {
    const deadline = Date.now() + 45_000
    while (!writes[number] && Date.now() < deadline) {
      const current = (await getVersions()).iterations.at(-1)
      assert.ok(!current?.finishedAt, current?.error ?? '模型启动前执行已结束')
      await delay(100)
    }
    assert.ok(writes[number], '未收到该轮独立写入请求')
    return writes[number]
  }
  const fusion = await post({...input, notes: 'private-fusion-note'})
  assert.equal(fusion.statusCode, 202, fusion.body)
  await writeFile(join(plan.path, 'Preview.tsx'), component('C'))
  await writeFile(join(plan.path, 'page.css'), style('C'))
  await writeFile(join(plan.path, 'design.md'), 'private-unrelated-design')
  completion.resolve(success)
  const trio = await finish()
  assert.equal(trio.fusion?.status, 'succeeded', trio.fusion?.error ?? '')
  const expectedVersion = trio.fusion.version
  assert.ok(expectedVersion)
  const {projectId} = (await app.inject(base)).json<{projectId: string}>()
  const listedOutcome = async () => {
    const response = await app.inject('/api/projects/' + projectId + '/tasks')
    assert.equal(response.statusCode, 200, response.body)
    assert.doesNotMatch(response.body, /private-fusion-note|secret-session-id|old-patch/)
    const item = response.json<{tasks: {id: string; outcome?: string}[]}>().tasks.find(row => row.id === trio.taskId)
    assert.ok(item)
    return item.outcome
  }
  const identity = {competitionId: trio.id, expectedVersion}
  const original = (await preview()).versions
  assert.ok(original)
  assert.equal(original.adopted, undefined)
  assert.notEqual(await listedOutcome(), 'web_adopted', '只生成融合版不代表用户采纳')
  assert.deepEqual(original.iterations, [])
  assert.deepEqual(await getVersions(), original)

  const choose = (revision: number, choice: string) => post({...identity, revision, choice}, prefix + '/adopt')
  const adopt = async (revision: number, choice: string) => {
    const response = await choose(revision, choice)
    assert.equal(response.statusCode, 200, response.body)
    const {versions} = response.json<{versions: WebVersions}>()
    assert.equal(versions.adopted, choice)
    assert.ok(versions.revision > revision)
    return versions
  }
  const improve = (payload: Record<string, unknown>) => post(payload, prefix + '/improve')
  const download = (revision: number, baseId: string, format = 'html', extra = {}) =>
    post({...identity, revision, baseId, format, ...extra}, prefix + '/export')
  assert.equal((await download(original.revision, 'C')).statusCode, 409)
  const request = prepareRequest('让计数按钮更醒目', {
    size: 'desktop', kind: '按钮', path: 'button', label: '阅读计划 C 0',
  })
  assert.equal(request, '【点选位置 · 电脑 · 按钮】button\n让计数按钮更醒目')
  const draft = {...identity, baseId: 'C', request, assignment, confirmCheck: true, confirmWrite: true}
  // 不允许沿用旧页面或未采纳的输入；选中版本本身不调用模型。
  assert.equal((await post({...identity, expectedVersion: input.expectedVersion, revision: original.revision, choice: 'C'},
    prefix + '/adopt')).statusCode, 409)
  assert.equal((await improve({...draft, revision: original.revision})).statusCode, 409)
  const selected = await adopt(original.revision, 'C')
  assert.equal(await listedOutcome(), 'web_adopted', '网页采纳不能标为写入原项目')
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal((await download(selected.revision, 'A')).statusCode, 409)
  assert.equal((await download(original.revision, 'C')).statusCode, 409)
  assert.equal((await download(selected.revision, 'C', 'exe')).statusCode, 400)
  assert.equal((await download(selected.revision, 'C', 'html', {path: 'design.md'})).statusCode, 400)
  const html = await download(selected.revision, 'C')
  assert.equal(html.statusCode, 200, html.statusCode === 200 ? '' : html.body.slice(0, 160))
  assert.match(String(html.headers['content-type']), /^text\/html/)
  assert.match(String(html.headers['content-disposition']), /^attachment;/)
  const content = JSON.parse(html.body.split('type="application/json">')[1].split('</script>')[0])
  assert.equal(content.source, componentBundle({entry: 'Preview.tsx', modules: {'Preview.tsx': component('C')},
    imports: {'Preview.tsx': {'./page.css': 'page.css'}}, styles: {'page.css': style('C')}}))
  assert.equal(content.css, style('C'))
  assert.ok(!html.body.includes('private-unrelated-design'))
  assert.deepEqual(await getVersions(), selected)
  assert.equal((await choose(original.revision, 'A')).statusCode, 409)
  assert.equal(writes.length, 1)
  assert.deepEqual(reads, [])
  assert.deepEqual(current(), trio)
  const first = {...draft, revision: selected.revision}
  for (const change of [{confirmWrite: false}, {confirmCheck: false}, {request: '   '}, {files: []}]) {
    const rejected = await improve({...first, ...change})
    assert.equal(rejected.statusCode, 400, rejected.body)
  }
  assert.equal((await improve({...first, baseId: 'B'})).statusCode, 409)
  await writeFile(join(plan.path, 'page.css'), style('A'))
  assert.equal((await improve(first)).statusCode, 409)
  await writeFile(join(plan.path, 'page.css'), style('C'))
  assert.deepEqual(await getVersions(), selected)
  assert.equal(writes.length, 1)

  const attempts = await Promise.all([improve(first), improve(first)])
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [202, 409], attempts.map(r => r.body).join('\n'))
  const running = attempts.find(r => r.statusCode === 202)!.json<{versions: WebVersions}>().versions
  assert.equal(running.adopted, 'C')
  assert.equal(running.iterations.length, 1)
  const iteration = running.iterations[0]
  assert.equal(iteration.baseId, 'C')
  assert.equal(iteration.number, 1)
  assert.equal(iteration.request, first.request)
  assert.equal(iteration.status, 'running')
  assert.equal((await download(running.revision, 'C')).statusCode, 409)
  assert.equal((await choose(running.revision, 'B')).statusCode, 409)
  const work = await write(1)
  assert.equal(writes.length, 2)
  assert.equal(work.cwd, iteration.path)
  assert.ok(![...workspaces, plan].some(item => item.path === work.cwd))
  assert.deepEqual(work.codexModel, {model: assignment.model, reasoningEffort: assignment.reasoningEffort})
  assert.equal(await git('-C', work.cwd, 'rev-parse', 'HEAD'), head)
  assert.equal(await readFile(join(work.cwd, 'Preview.tsx'), 'utf8'), component('C'))
  assert.equal(await readFile(join(work.cwd, 'page.css'), 'utf8'), style('C'))
  await assert.rejects(realpath(join(work.cwd, 'design.md')), {code: 'ENOENT'})
  assert.doesNotMatch(work.prompt, /private-|aw-webc-|secret-session|history-summary|old-patch|old-command|design\.md|hidden-title/)
  const sent = JSON.parse(work.prompt.trim().split('\n').at(-1)!)
  assert.doesNotMatch(sent.request, /阅读计划 C 0/)
  const byPath = (a: {path: string}, b: {path: string}) => a.path.localeCompare(b.path)
  assert.deepEqual({...sent, files: sent.files.toSorted(byPath)}, {
    goal: '做一个阅读计划页面', acceptance: '点击按钮计数', request,
    files: [{path: 'Preview.tsx', content: component('C')}, {path: 'page.css', content: style('C')}].sort(byPath),
  })
  const next = component('改进版')
  await writeFile(join(work.cwd, 'Preview.tsx'), next)
  await writeFile(join(work.cwd, 'page.css'), style('A'))
  const verifiedExit = {ok: false, cancelled: false, exitTimedOut: true, error: '收尾超时'} as const
  work.completion.resolve(verifiedExit)
  const done = await finished()
  const improved = done.iterations[0]
  assert.equal(improved.exitTimedOut, true)
  assert.equal(improved.id, iteration.id)
  assert.equal(improved.status, 'succeeded', improved.error ?? '')
  assert.equal(improved.check?.ok, true)
  assert.equal(improved.check?.trials[0]?.outcome, 'changed')
  assert.equal(done.adopted, 'C')
  assert.deepEqual((await preview()).versions, done)
  assert.equal((await improve(first)).statusCode, 409)

  // 历史对照和继续优化都读已冻结的产物，而不是其他进程随后改动的文件。
  await writeFile(join(work.cwd, 'Preview.tsx'), component('本地临时编辑'))
  const compare = await app.inject(base + prefix + '/compare/' + improved.id)
  assert.equal(compare.statusCode, 200, compare.body)
  const {items} = compare.json<{items: PreviewSource[]}>()
  assert.deepEqual(items.map(item => item.slot), ['C', '优化 1'])
  assert.equal(items[1].candidateId, improved.id)
  assert.equal(items[1].executionId, improved.id)
  assert.deepEqual(items.map(item => item.componentStyles), [style('C'), style('A')])
  assert.notEqual(items[0].snapshotHash, items[1].snapshotHash)
  assert.notEqual(items[0].componentId, items[1].componentId)
  await checkCounter(app, items[0], '阅读计划 C')
  await checkCounter(app, items[1], '阅读计划 改进版')

  const picked = await adopt(done.revision, improved.id)
  assert.equal((await download(done.revision, 'C')).statusCode, 409)
  const zip = await download(picked.revision, improved.id, 'zip')
  assert.equal(zip.statusCode, 200, zip.statusCode === 200 ? '' : zip.body.slice(0, 160))
  assert.equal(zip.headers['content-type'], 'application/zip')
  assert.ok(zip.rawPayload.includes(Buffer.from(next)))
  assert.ok(!zip.rawPayload.includes(Buffer.from('本地临时编辑')))
  assert.ok(!zip.rawPayload.includes(Buffer.from('private-unrelated-design')))
  assert.deepEqual(await getVersions(), picked)
  assert.equal((await choose(done.revision, 'C')).statusCode, 409)
  const second = await improve({...first, revision: picked.revision, request: '再放大些', baseId: improved.id})
  assert.equal(second.statusCode, 202, second.body)
  const again = await write(2)
  assert.notEqual(again.cwd, work.cwd)
  assert.equal(await readFile(join(again.cwd, 'Preview.tsx'), 'utf8'), next)
  assert.equal(await readFile(join(again.cwd, 'page.css'), 'utf8'), style('A'))
  const secondId = second.json<{versions: WebVersions}>().versions.iterations[1].id
  const cancel = (iterationId: string) => post({iterationId}, prefix + '/cancel')
  assert.equal((await cancel(randomUUID())).statusCode, 409)
  assert.equal((await cancel(secondId)).statusCode, 200)
  const stopped = await finished()
  assert.equal(stopped.iterations[1].status, 'cancelled')
  assert.equal(stopped.adopted, improved.id)
  assert.equal((await choose(stopped.revision, secondId)).statusCode, 409)
  const restored = await adopt(stopped.revision, 'C')
  assert.equal(restored.iterations.length, 2)

  // 还原的 C 已经相对 Git 基准有改动，但没有相对采纳版产生任何新变化。
  const empty = await improve({...first, revision: restored.revision})
  assert.equal(empty.statusCode, 202, empty.body)
  const unchanged = await write(3)
  unchanged.completion.resolve(success)
  const final = await finished()
  assert.equal(final.iterations[2].status, 'failed')
  assert.match(final.iterations[2].error ?? '', /没有改变/)
  assert.equal(final.adopted, 'C')
  assert.equal((await choose(final.revision, final.iterations[2].id)).statusCode, 409)
  assert.equal(writes.length, 4)
  assert.deepEqual(reads, [])
  assert.deepEqual(current(), trio)
  assert.equal((await post({operation: 'merge', reviewId: improved.id}, '/merge/preview')).statusCode, 409)
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('status', '--porcelain'), '')
  for (const {path, slot} of [...workspaces, {...plan, slot: 'C'}]) {
    assert.equal(await readFile(join(path, 'Preview.tsx'), 'utf8'), component(slot))
    assert.equal(await readFile(join(path, 'page.css'), 'utf8'), style(slot))
  }
  assert.equal(await readFile(join(plan.path, 'design.md'), 'utf8'), 'private-unrelated-design')
  const reopened = new Store(dbPath)
  try { assert.deepEqual(reopened.webVersions.get(trio.id, expectedVersion), final) } finally { reopened.close() }
})
