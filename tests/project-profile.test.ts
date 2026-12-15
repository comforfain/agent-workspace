import assert from 'node:assert/strict'
import test from 'node:test'
import {describeProject} from '../server/project-profile.ts'
import type {ProjectFacts} from '../server/profile-reader.ts'

function facts(files:string[], values:Partial<ProjectFacts> = {}):ProjectFacts {
  return {dir:'.',files,python:[],hasNodeModules:false,hasVenv:false,...values}
}

test('先按清单和锁文件选择工具，再从约定的脚本名中挑选入口，不拼接项目里的命令', () => {
  const manifest = {dependencies:['react','vite'],scripts:['serve','dev','build','test:unit','test & private']}
  for (const [file,tool] of [['package-lock.json','npm'],['yarn.lock','yarn'],['pnpm-lock.yaml','pnpm'],['bun.lockb','bun']]) {
    const profile = describeProject([facts(['package.json',file,'index.html'],{manifest})],false)
    assert.equal(profile.status,'identified')
    const [first] = profile.parts
    assert.equal(profile.parts.length,1)
    assert.match(first.title,/React.*Vite/)
    assert.equal(first.run,tool+' run dev')
    assert.equal(first.test,tool+' run test:unit')
    assert.equal(first.build,tool+' run build')
    assert.doesNotMatch(JSON.stringify(profile),/private/)
    assert.ok(profile.advice.some(line => line.includes('浏览器')))
  }
  const conflict = describeProject([facts(['package.json','yarn.lock'],{manifest:{...manifest,manager:'pnpm'}})],false)
  assert.equal(conflict.parts[0].test,undefined)
  assert.equal(conflict.parts[0].run,undefined)
  assert.match(conflict.parts[0].note!,/多种/)
})

test('组合项目保留各自目录和入口，工作区的前端可沿用顶层包管理工具', () => {
  const root = facts(['pnpm-lock.yaml'])
  const web = facts(['package.json'],{dir:'apps/web',manifest:{scripts:['dev','test'],dependencies:['vue']}})
  const api = facts(['requirements.txt','manage.py'],{dir:'api',python:['django','pytest']})
  const profile = describeProject([root,web,api],false)
  assert.deepEqual(profile.parts.map(item=>item.dir),['apps/web','api'])
  assert.equal(profile.parts[0].run,'pnpm run dev')
  assert.equal(profile.parts[1].run,'python manage.py runserver')
  assert.equal(profile.parts[1].test,'python -m pytest')
  assert.equal(new Set(profile.advice).size,profile.advice.length)
  assert.doesNotMatch(profile.advice.join(''),/apps\/web|pnpm|runserver|pytest/)
})

test('既有任务页沿用 Windows 入口，普通 Python 工程不猜测测试框架或接口对象', () => {
  const known = facts(['start.cmd','dns_rule_engine/web.py','dns_rule_engine/web_ui.html','tests/test_list.py'])
  const profile = describeProject([known],false)
  assert.equal(profile.parts[0].run,'start.cmd')
  assert.equal(profile.parts[0].test,'python -m unittest discover -s tests')
  assert.ok(profile.advice.some(item => item.includes('旧结果')))
  const api = describeProject([facts(['main.py','tests/test_abc.py'],{python:['fastapi']})],false)
  assert.equal(api.parts[0].run,undefined)
  assert.equal(api.parts[0].test,undefined)
  assert.match(api.parts[0].note!,/测试文件/)
  assert.equal(describeProject([facts(['main.py'])],false).parts[0].run,'python main.py')
})

test('按文件标志提示静态网页和常见编译项目，不给库项目杜撰启动方式', () => {
  for (const [file,run,check] of [
    ['index.html','index.html',undefined],['Cargo.toml',undefined,'cargo test'],['go.mod',undefined,'go test ./...'],
    ['pom.xml',undefined,'mvn test'],['build.gradle.kts',undefined,'gradle test'],['Example.csproj',undefined,'dotnet test'],
  ] as const) {
    const profile = describeProject([facts([file])],false)
    assert.equal(profile.parts[0].run,run)
    assert.equal(profile.parts[0].test,check)
    assert.ok(profile.advice.length)
  }
  const multiple = describeProject([facts(['foo.sln','bar.csproj'])],false)
  assert.equal(multiple.parts[0].test,undefined)
  assert.match(multiple.parts[0].note!,/多个工程/)
})

test('新项目、未识别、清单读取不全和组件过多分别提示，不把部分结果当成完整检查', () => {
  assert.equal(describeProject([facts([])],false,true).status,'empty')
  assert.equal(describeProject([facts(['README.md'])],false).status,'unknown')
  assert.equal(describeProject([facts([],{hasFiles:true})],false,true).status,'unknown')
  assert.equal(describeProject([facts([],{hasFiles:false})],false).status,'empty')
  assert.equal(describeProject([],true,true).status,'incomplete')
  const bad = describeProject([facts(['package.json'],{invalidPackage:true})],false)
  assert.equal(bad.status,'incomplete')
  assert.equal(bad.parts[0].run,undefined)
  const many = describeProject(Array.from({length:10},(_,i)=>facts(['go.mod'],{dir:'apps/a'+i})),false)
  assert.equal(many.status,'incomplete')
  assert.equal(many.parts.length,8)
})

test('多个入口不会互相补齐启动和测试方式，普通测试文件不会被当成已确认的框架', () => {
  const html = facts(['public/index.html'])
  const api = facts(['test/widget_test.py'],{dir:'backend'})
  const mixed = describeProject([html,api],false)
  assert.equal(mixed.parts[0].run,'public/index.html')
  assert.equal(mixed.parts[1].test,undefined)
  assert.match(mixed.parts[1].note!,/测试文件/)
  assert.match(mixed.summary,/分别查看/)
  assert.ok(mixed.advice.some(a=>a.includes('核对项目说明')))
  const pageAndLib = describeProject([facts(['index.htm']),facts(['Cargo.toml'],{dir:'api'})],false)
  assert.equal(pageAndLib.parts[0].run,'index.htm')
  assert.equal(pageAndLib.parts[1].test,'cargo test')
  assert.doesNotMatch(pageAndLib.summary,/找到了启动和测试方式/)
})
