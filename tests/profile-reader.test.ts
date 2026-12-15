import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {link, mkdir, mkdtempDisposable, realpath, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {readProjectFacts} from '../server/profile-reader.ts'

const project = async () => mkdtempDisposable(join(await realpath(tmpdir()),'aw-profile-'))
async function file(root:string, name:string, value = '') {
  const path = join(root,name)
  await mkdir(dirname(path),{recursive:true})
  await writeFile(path,value)
}

test('项目特征只提取常规包名和有效脚本名称，不执行脚本或带出命令和私有内容', async () => {
  await using temp = await project()
  const root = temp.path
  await file(root,'package.json',JSON.stringify({
    name:'PRIVATE_NAME',packageManager:'pnpm@10.1.2',
    scripts:{dev:'node probe.cjs --PRIVATE_RECORD',start:'  ',preinstall:'node probe.cjs',
      test:'echo "Error: no test specified" && exit 1','test:unit':'node --test',lint:'exit 0'},
    dependencies:{'@angular/core':'*',react:'file:PRIVATE_NAME','../PRIVATE_NAME':'*','api-token':'*'},
    devDependencies:{vite:'6.0.0',react:'*'},
  }))
  await file(root,'probe.cjs',"require('node:fs').writeFileSync(__dirname+'/executed','1')")
  for (const name of ['pnpm-lock.yaml','src/main.ts','server/index.ts','web/App.tsx','node_modules/fake/package.json',
    '.venv/pyvenv.cfg','README.md','.env','.env.local','tests/test_password.py','docs/private.md']) {
    await file(root,name,'PRIVATE_VALUE')
  }
  const facts = await readProjectFacts(root,['.venv','node_modules'])
  assert.equal(facts.partial,false)
  assert.equal(facts.parts.length,1)
  assert.deepEqual(facts.parts[0],{dir:'.',files:['package.json','pnpm-lock.yaml','src/main.ts'],
    manifest:{manager:'pnpm',scripts:['dev','test:unit'],dependencies:['@angular/core','react','vite']},
    python:[],hasNodeModules:true,hasVenv:true,hasFiles:true})
  assert.equal(existsSync(join(root,'executed')),false)
})

test('只检查约定位置，分开统计各组件，忽略嵌套仓库和明确排除的路径', async () => {
  await using temp = await project()
  const root = temp.path
  for (const name of ['frontend/index.html','frontend/public/index.html','backend/pytest.ini','backend/tests/test_web.py',
    'apps/desktop/Project.slnx','apps/desktop/Project.csproj','apps/embedded/.git/HEAD','apps/embedded/index.html',
    'apps/legacy/pom.xml','api/go.mod','web/build.gradle.kts','web/gradlew.bat','client/pom.xml','client/mvnw.cmd',
    'packages/core/Cargo.toml','packages/core/src/main.rs','packages/core/src/lib.rs','other/server/package.json',
    'ui/.git','ui/package.json','frontend/tests/test_app.js']) await file(root,name)
  await file(root,'backend/requirements.txt','Django>=4.2 # Flask\n# streamlit\n-r local.txt\n')
  await file(root,'backend/pyproject.toml',[
    '[project]','description = "gradio"', 'dependencies = [','"fastapi[standard]>=2",','"uvicorn"]',
    '[tool.poetry.group.dev.dependencies]','Pytest = "^8"','[tool.poetry.scripts]','flask = "example"',
  ].join('\n'))
  const facts = await readProjectFacts(root,['apps\\legacy\\','frontend/tests/test_app.js'])
  assert.equal(facts.partial,false)
  assert.deepEqual(facts.parts.map(p=>p.dir),['.','api','apps/desktop','backend','client','frontend','packages/core','web'])
  assert.ok(facts.parts.every(p=>p.hasFiles))
  const byName = Object.fromEntries(facts.parts.map(p=>[p.dir,p]))
  assert.deepEqual(byName.backend.python,['django','fastapi','pytest','uvicorn'])
  assert.deepEqual(byName.backend.files,['pyproject.toml','pytest.ini','requirements.txt','tests/test_web.py'])
  assert.deepEqual(byName['apps/desktop'].files,['Project.csproj','Project.slnx'])
  assert.deepEqual(byName.frontend.files,['index.html','public/index.html'])
  assert.deepEqual(byName['packages/core'].files,['Cargo.toml','src/lib.rs','src/main.rs'])
  assert.deepEqual(byName.client.files,['mvnw.cmd','pom.xml'])
  assert.deepEqual(byName.web.files,['build.gradle.kts','gradlew.bat'])
})

test('本地网页试用和测试只记录入口文件，不读样例和脚本内容', async () => {
  await using temp = await project()
  const markers = ['start.cmd','dns_rule_engine/web_ui.html','dns_rule_engine/web.py','dns_rule_engine/__main__.py',
    'tests/test_web_ui_races.js','tests/__init__.py','tests/test_llm.py']
  for (const path of [...markers,'data/test_web.py','tests/dump.json','dns_rule_engine/credentials.py']) {
    await file(temp.path,path,'PRIVATE_VALUE')
  }
  const facts = await readProjectFacts(temp.path)
  assert.equal(facts.partial,false)
  assert.deepEqual(facts.parts[0].files,markers.sort())
})

test('空文件夹和仅有普通资料的文件夹可以区分，不在结果中列出资料', async () => {
  await using temp = await project()
  const root = temp.path
  await file(root,'.git/HEAD')
  await file(root,'excluded/ignored')
  await file(root,'.venv/pyvenv.cfg')
  await mkdir(join(root,'空文件夹'))
  const read = () => readProjectFacts(root,['excluded'])
  assert.equal((await read()).parts[0].hasFiles,false)
  await file(root,'notes/普通说明 (副本).md','PRIVATE_VALUE')
  const facts = await read()
  assert.equal(facts.parts[0].hasFiles,true)
  assert.deepEqual(facts.parts[0].files,[])
  assert.equal((await readProjectFacts(join(root,'missing'))).partial,true)
})

test('配置损坏、过大或带有明文凭据时只返回不完整标记，不回传内容和路径', async () => {
  await using temp = await project()
  for (const text of ['{PRIVATE_VALUE',JSON.stringify({api_key:'PRIVATE_VALUE'}),JSON.stringify({name:'x'.repeat(131072)})]) {
    await file(temp.path,'package.json',text)
    const facts = await readProjectFacts(temp.path)
    assert.equal(facts.partial,true)
    assert.equal(facts.parts[0].invalidPackage,true)
    assert.equal(facts.parts[0].manifest,undefined)
    assert.doesNotMatch(JSON.stringify(facts),/PRIVATE_VALUE|aw-profile-/)
  }
})

test('不读取硬链接配置', async () => {
  await using temp = await project()
  const root = join(temp.path,'project'), elsewhere = join(temp.path,'other')
  await mkdir(root)
  await file(elsewhere,'package.json',JSON.stringify({scripts:{dev:'node hidden'}}))
  await link(join(elsewhere,'package.json'),join(root,'package.json'))
  const facts = await readProjectFacts(root)
  assert.equal(facts.partial,true)
  assert.equal(facts.parts.length,1)
  assert.deepEqual(facts.parts[0].files,[])
  assert.equal(facts.parts[0].manifest,undefined)
})

test('不进入目录链接或接受链接根目录', async t => {
  await using temp = await project()
  const root = join(temp.path,'project'), elsewhere = join(temp.path,'other')
  await mkdir(root)
  await file(elsewhere,'package.json',JSON.stringify({scripts:{dev:'node hidden'}}))
  try {
    await symlink(elsewhere,join(root,'frontend'),process.platform==='win32'?'junction':'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code==='EPERM') return t.skip('当前环境不允许创建测试目录链接')
    throw error
  }
  const facts = await readProjectFacts(root)
  assert.equal(facts.partial,true)
  assert.equal(facts.parts.length,1)
  const linked = await readProjectFacts(join(root,'frontend'))
  assert.equal(linked.partial,true)
  assert.ok(linked.parts.every(p=>p.files.length===0))
})

test('项目组件超过上限时保留有限的结果，并提示未检查完', async () => {
  await using temp = await project()
  for (let i=0;i<18;i++) await file(temp.path,'packages/app-'+i+'/package.json','{}')
  const facts = await readProjectFacts(temp.path)
  assert.equal(facts.partial,true)
  assert.equal(facts.parts.length,16)
})
