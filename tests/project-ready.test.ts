import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement, type ComponentProps} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {ProjectPreparation} from '../shared/project-preparation.ts'
import {loadComponent} from './render-component.ts'

const {ProjectReadyPanel, useProjectReady} = await loadComponent<typeof import('../web/project-ready.tsx')>('web/project-ready.tsx')
const project = {id: 'sample', name: '样例', path: 'D:\\CODE\\样例'}
const fail = () => assert.fail('仅展示面板不能发起确认或刷新')
const plan: ProjectPreparation = {
  kind: 'initial', message: '即将保存现有程序。', files: ['src/app.tsx', '<img>.txt'], excluded: ['.env'],
  branch: 'main', token: 'secret-plan-token',
}
function render(props: Omit<ComponentProps<typeof ProjectReadyPanel>, 'refresh' | 'confirm' | 'project'>) {
  return renderToStaticMarkup(createElement(ProjectReadyPanel, {...props, project, refresh: fail, confirm: fail}))
}

test('未预检不能启动任务，关闭检查不显示提示；检查完成不再提供确认操作', () => {
  function Screen({enabled}: {enabled: boolean}) {
    const check = useProjectReady(project, enabled)
    assert.equal(check.ready, false)
    assert.equal(check.busy, enabled)
    return check.panel
  }
  assert.equal(renderToStaticMarkup(createElement(Screen, {enabled: false})), '')
  assert.match(renderToStaticMarkup(createElement(Screen, {enabled: true})), /正在检查项目文件/)
  const prepared = {...plan, kind: 'ready' as const}
  assert.equal(render({plan: prepared}), '')
  assert.match(render({plan: prepared, saved: true}), /本地版本已保存/)
})

test('空目录、已有代码、待提交修改分别说明作用范围，确认按钮不会提交外层表单', () => {
  const empty = render({plan: {...plan, kind: 'empty', files: [], excluded: []}})
  assert.match(empty, /从空文件夹开始.*本地 Git 版本记录.*不会上传文件.*不会调用模型.*确认并保存初始版本/)
  assert.doesNotMatch(empty, /确认并创建项目/)
  assert.doesNotMatch(empty, /<ul|已暂存|展开清单/)
  const initial = render({plan})
  assert.ok(initial.includes(project.path))
  assert.match(initial, /main.*本次保存 2 项.*src\/app.tsx.*&lt;img&gt;\.txt.*本次不保存 1 项.*\.env/)
  assert.match(initial, /密钥或私人资料.*本地 Git 版本记录.*不会上传文件.*不会调用模型.*确认并保存初始版本/)
  const changes = render({plan: {...plan, kind: 'changes'}})
  assert.match(changes, /清单里的改动提交到本机 Git.*已暂存.*确认并保存当前版本/)
  for (const html of [empty, initial, changes]) {
    assert.equal(html.match(/<button type="button"/g)?.length, 2)
    assert.doesNotMatch(html, /<form|submit|secret-plan-token|<img>/)
  }
})

test('已有删除会在清单中单独标明，列出忽略规则的本机影响', () => {
  const html = render({plan: {...plan, kind: 'changes', deleted: ['src/app.tsx']}})
  assert.match(html, /已删除<\/span><bdi>src\/app.tsx/)
  assert.match(html, /清单中有 1 项之前已经删除.*只记录这次变化，不会再删除文件/)
  assert.match(html, /\.env.*留在电脑上.*写入本机忽略规则/)
  assert.doesNotMatch(render({plan:{...plan, excluded: []}}), /本机忽略规则|之前已经删除/)
})

test('禁止操作、缺少确认凭证和请求失败时只能重新检查，不显示提交按钮', () => {
  for (const html of [
    render({plan: {...plan, kind: 'blocked', message: '项目正在运行'}}),
    render({plan: {...plan, token: undefined}}),
    render({error: '请核对文件变化'}),
  ]) {
    assert.match(html, /重新检查/)
    assert.equal(html.match(/<button/g)?.length, 1)
    assert.doesNotMatch(html, /确认并|secret-plan-token/)
  }
  assert.match(render({error: '请核对文件变化'}), /role="alert">请核对文件变化/)
})

test('本机保存期间禁止重复点击和刷新', () => {
  const html = render({plan, saving: true})
  assert.match(html, /aria-busy="true".*正在保存/)
  assert.equal(html.match(/<button[^>]+disabled/g)?.length, 2)
})

test('项目已经就绪仍提示副本将缺哪些测试，保存前后都只展示有限的文件名', () => {
  const testInventory = {status: 'missing' as const, missingCount: 9,
    samples: ['tests/<web>.py', ...Array.from({length:8}, (_, i) => 'tests/test_' + i + '.py')]}
  const prepared = {...plan, kind:'ready' as const, testInventory}
  const html = render({plan:prepared})
  assert.match(html,/9 个测试文件不会带进副本.*可以继续.*不会自动复制/)
  assert.match(html,/只列出 5 个.*tests\/&lt;web&gt;\.py.*tests\/test_3.py/)
  assert.doesNotMatch(html,/test_4.py|<web>|确认并|已保存|还不能开始/)
  assert.match(html,/<button type="button".*重新检查/)
  assert.match(render({plan:prepared, saved:true}), /本地版本已保存.*9 个测试文件/)
  for (const kind of ['initial', 'changes'] as const) {
    const pending = render({plan:{...plan, kind, testInventory}})
    assert.match(pending,/9 个测试文件不会带进副本.*确认并保存/)
    assert.equal(pending.match(/重新检查/g)?.length,1)
  }
})

test('准备时检查不全给出重查提示，不能把未知数量说成没有漏项', () => {
  const prepared = {...plan, kind:'ready' as const}
  const html = render({plan:{...prepared, testInventory:{status:'unknown',missingCount:0,samples:[]}}})
  assert.match(html,/没能核对全部测试文件.*可以继续.*重新检查/)
  assert.doesNotMatch(html,/0 个测试文件|查看文件名|确认并/)
  assert.equal(render({plan:{...prepared,testInventory:{status:'complete',missingCount:0,samples:[]}}}), '')
})
