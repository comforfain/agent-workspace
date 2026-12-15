import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {ProjectEnvironment, ProjectProfile} from '../shared/project-profile.ts'
import {loadComponent} from './render-component.ts'

const {ProjectProfileCard} =
  await loadComponent<typeof import('../web/project-profile.tsx')>('web/project-profile.tsx')
const profile: ProjectProfile = {
  status: 'identified', summary: '找到了启动入口。', advice: ['检查搜索功能。'],
  parts: [{title: 'Python 网页', dir: '.', run: 'python app.py'}],
}
const environment: ProjectEnvironment = {
  summary: '这台电脑有 Python，运行前还有一项需要留意。', status: 'attention',
  items: [
    {status: 'found', label: 'Python', detail: '这台电脑上找到了 Python。'},
    {status: 'attention', label: '隔离运行', detail: '要试用时请先打开 Docker Desktop。'},
    {status: 'unknown', label: '测试工具', detail: '还无法确定该用哪种工具。'},
  ],
}
function render(input: ProjectProfile) {
  const fail = () => assert.fail('展示运行条件时不得刷新或更改草稿')
  return renderToStaticMarkup(createElement(ProjectProfileCard, {
    profile: input, acceptance: '保留我写的要求。', disabled: false, refresh: fail, onUse: fail,
  }))
}

test('先显示电脑检查摘要，运行条件和命令默认折叠，没有启动或安装操作', () => {
  const html = render({...profile, environment})
  assert.match(html, /Python 网页.*这台电脑有 Python.*运行前检查.*启动和测试方式.*查看 1 条检查建议/)
  assert.doesNotMatch(html, /找到了启动入口|已通过|可以直接运行|<button(?! type="button")|<form|<a /)
  assert.equal(html.match(/aria-expanded="false"/g)?.length, 3)
  assert.equal(html.match(/class="project-profile-body" hidden/g)?.length, 3)
  for (const [, id] of html.matchAll(/aria-controls="([^"]+)"/g)) assert.ok(html.includes('id="' + id + '"'))
  assert.equal(html.match(/<button /g)?.length, 5)
  assert.match(html, /已找到.*请留意.*待核对/)
  assert.match(html, /没有启动项目、运行测试或安装软件/)
  assert.match(html, /重新检查.*python app.py.*加入检查要求/)
  for (const item of environment.items) assert.ok(html.includes(item.detail))
})

test('项目识别不完整时保留警告，运行前检查文本按普通文字显示', () => {
  const html = render({...profile, status: 'incomplete', summary: '部分项目文件没看到。', environment: {
    status: 'unknown', summary: '还有内容要核对。',
    items: [{label: '<目录>', detail: '<script>演示</script>', status: 'unknown'}],
  }})
  assert.match(html, /部分项目文件没看到。.*运行前检查.*还有内容要核对。/)
  assert.match(html, /&lt;目录&gt;.*待核对.*&lt;script&gt;演示&lt;\/script&gt;/)
  assert.doesNotMatch(html, /<script>/)
})

test('旧数据或运行条件异常时只隐藏这一栏，保留识别、刷新和建议功能', () => {
  const previous = render(profile)
  assert.match(previous, /找到了启动入口.*启动和测试方式.*重新检查.*加入检查要求/)
  assert.doesNotMatch(previous, /运行前检查/)
  for (const invalid of [null, {status: 'success'}, {status: '__proto__'}, {summary: ' '}, {summary: '字'.repeat(241)},
    {items: []}, {items: [null]}, {items: Array(65).fill(environment.items[0])},
    {items: [{...environment.items[0], status: 'constructor'}]}, {items: [{...environment.items[0], label: {}}]},
    {items: [{...environment.items[0], detail: '字'.repeat(641)}]}]) {
    const value = invalid && {...environment, ...invalid}
    assert.equal(render({...profile, environment: value as unknown as ProjectEnvironment}), previous)
  }
})
