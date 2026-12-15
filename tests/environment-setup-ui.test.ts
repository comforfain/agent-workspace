import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElement, type ComponentProps} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {ProjectEnvironment, ProjectProfile} from '../shared/project-profile.ts'
import {loadComponent} from './render-component.ts'

const {ProjectProfileCard} =
  await loadComponent<typeof import('../web/project-profile.tsx')>('web/project-profile.tsx')
const offer = {kind:'start-docker' as const, token:'ab14'.repeat(16)}
const environment: ProjectEnvironment = {
  summary:'试用前需要开启 Docker。',status:'attention',
  items:[{label:'试用和 Python 补测',detail:'现在连不上 Docker Desktop。',status:'attention'}],
  setup:offer,
}
const profile: ProjectProfile = {
  summary:'找到了启动入口。',status:'identified',parts:[{dir:'.',title:'任务页面'}],advice:[],environment,
}
const fail = () => assert.fail('展示运行条件不能启动、取消或提交任务')
const setup = {running:false,start:fail,cancel:fail}
function render(overrides:Partial<ComponentProps<typeof ProjectProfileCard>> = {}) {
  return renderToStaticMarkup(createElement(ProjectProfileCard,{
    profile,acceptance:'保留原文',disabled:false,onUse:fail,setup,...overrides,
  }))
}

test('一键准备入口默认可见，确认前保留明确说明和取消入口，没有提交按钮或凭证文本', () => {
  const html = render()
  assert.match(html,/aria-expanded="false">一键准备<\/button>.*<div hidden="".*确认准备运行环境/)
  assert.match(html,/已有的 Docker Desktop.*自动检查.*不会下载.*不会启动项目或运行测试/)
  assert.match(html,/自动启动其他容器.*内存/)
  assert.match(html,/disabled="">取消.*disabled="".*aria-describedby="[^"]+">确认启动 Docker/)
  for (const [,ids] of html.matchAll(/aria-(?:controls|describedby)="([^"]+)"/g)) {
    for (const id of ids.split(' ')) assert.ok(html.includes('id="' + id + '"'))
  }
  assert.ok(!html.includes(offer.token))
  assert.doesNotMatch(html,/<form|<button(?! type="button")|停止等待/)
})

test('没有有效操作、正在保存、环境已经找到或凭证格式不符时不显示启动选项', () => {
  for (const value of [undefined,null,{}, {...offer,kind:'open'}, {...offer,token:offer.token.toUpperCase()},
    {...offer,token:offer.token.slice(1)}, {...offer,token:offer.token + '0'}, {...offer,token:[offer.token]}]) {
    const html = render({profile:{...profile,environment:{...environment,setup:value as ProjectEnvironment['setup']}}})
    assert.match(html,/运行前检查/)
    assert.doesNotMatch(html,/一键准备|确认启动/)
  }
  assert.doesNotMatch(render({disabled:true}),/一键准备|确认启动/)
  assert.doesNotMatch(render({setup:undefined}),/一键准备|确认启动/)
  assert.doesNotMatch(render({profile:{...profile,environment:{...environment,status:'found'}}}),/一键准备|确认启动/)
})

test('等候期间不重复提供启动按钮，表单忙时仍能停止等候，结束后折叠状态也能读到消息', () => {
  const running = render({disabled:true,setup:{...setup,running:true}})
  assert.match(running,/role="status".*正在等待 Docker Desktop.*不会关闭 Docker Desktop/)
  assert.match(running,/<button type="button">停止等待<\/button>/)
  assert.doesNotMatch(running,/一键准备|确认启动/)
  const finished = render({profile:{...profile,environment:{...environment,status:'found',setup:undefined}},
    setup:{...setup,message:'检查完成。<示例>'}})
  assert.match(finished,/role="status">检查完成。&lt;示例&gt;.*project-profile-body" hidden/)
  assert.doesNotMatch(finished,/一键准备|停止等待|确认启动/)
})
