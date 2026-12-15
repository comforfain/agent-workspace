import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement, type ComponentProps} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {ProjectProfile} from '../shared/project-profile.ts'
import {manualLimits, manualTask} from '../web/manual-task.ts'
import {loadComponent} from './render-component.ts'

const {ProjectProfileCard, planAdvice} =
  await loadComponent<typeof import('../web/project-profile.tsx')>('web/project-profile.tsx')
const profile: ProjectProfile = {
  status: 'identified', summary: '找到了网页版和自带的测试。', advice: ['打开页面确认能正常显示。', '试试筛选。'],
  parts: [{title: 'React + Vite', dir: 'web', run: 'npm run dev', test: 'npm test', build: 'npm run build'},
    {title: 'Python', dir: '<sample>', note: '没有找到启动入口。'}],
}
const fail = () => assert.fail('只展示建议时不应刷新项目或改动草稿')
function render(props: Partial<ComponentProps<typeof ProjectProfileCard>> = {}) {
  return renderToStaticMarkup(createElement(ProjectProfileCard, {
    profile, acceptance: '', disabled: false, onUse: fail, ...props,
  }))
}

test('识别卡先概括项目，命令和建议默认折叠，只提供查看、追加和按需刷新', () => {
  const html = render({refresh: fail})
  assert.match(html, /React \+ Vite · Python/)
  assert.match(html, /找到了网页版和自带的测试/)
  assert.match(html, /查看 2 条检查建议/)
  assert.equal(html.match(/aria-expanded="false"/g)?.length, 2)
  assert.equal(html.match(/class="project-profile-body" hidden/g)?.length, 2)
  assert.match(html, /还没有启动程序或运行测试/)
  assert.match(html, /npm run dev.*npm test.*npm run build/)
  assert.match(html, /&lt;sample&gt;/)
  assert.match(html, /没有找到启动入口/)
  assert.match(html, /试试筛选。/)
  assert.equal(html.match(/重新检查/g)?.length, 1)
  assert.doesNotMatch(html, /<button(?! type="button")|<form|<a |<sample>/)
  assert.doesNotMatch(render(), /重新检查/)
})

test('空目录、识别不全和提示损坏都无需用户确认，不显示不存在的命令', () => {
  for (const status of ['empty', 'unknown', 'incomplete'] as const) {
    const html = render({profile: {status, summary: '可以继续填写需求。', advice: [], parts: []}})
    assert.match(html, /可以继续填写需求/)
    assert.doesNotMatch(html, /<button|启动和测试方式|加入检查要求/)
  }
  assert.equal(render({profile: {...profile, parts: null} as unknown as ProjectProfile}), '')
  assert.equal(render({profile: {...profile, advice: [{}]} as unknown as ProjectProfile}), '')
})

test('检查建议只能追加缺少的行，手写原文和默认要求都保留，重复点击不会重复添加', () => {
  const draft = '  第一行。\r\n  试试筛选。  \r\n'
  const planned = planAdvice(draft, [...profile.advice, ' ', ' 试试筛选。 '])
  assert.deepEqual(planned.lines, profile.advice)
  assert.deepEqual(planned.extra, [profile.advice[0]])
  assert.equal(planned.next, draft + profile.advice[0])
  assert.equal(planAdvice(planned.next, profile.advice).next, planned.next)
  assert.equal(planAdvice('', profile.advice).next, profile.advice.join('\n'))
  const original = manualTask('原需求', '原标题', '').payload
  const next = planAdvice(original.acceptance, profile.advice).next
  assert.equal(next, original.acceptance + '\n' + profile.advice.join('\n'))
  assert.match(render({acceptance: next}), /disabled=""[^>]*>加入检查要求.*已在下方/)
})

test('计入分隔换行，刚好达到字数上限允许追加，超限或保存中禁止更改', () => {
  const draft = '字'.repeat(manualLimits.acceptance - profile.advice.join('\n').length - 1)
  assert.equal(planAdvice(draft, profile.advice).tooLong, false)
  assert.doesNotMatch(render({acceptance: draft}), /disabled=/)
  const over = render({acceptance: draft + '字'})
  assert.match(over, /disabled="".*加入检查要求.*会超过 8000 字/)
  assert.equal(render({disabled: true, refresh: fail}).match(/disabled=""/g)?.length, 2)
})
