import assert from 'node:assert/strict'
import {mkdir, mkdtempDisposable, readdir, readFile, realpath, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import type {ProjectPreparation} from '../shared/project-preparation.ts'

test('重新识别项目只显示可用入口，旧清单不能保存，确认后仍保留识别结果', {timeout:60_000}, async t => {
  await using temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'aw-profile-api-'))
  const project = join(temp.path, '网页')
  const dataDir = join(temp.path, 'data')
  await Promise.all([mkdir(project), mkdir(dataDir)])
  const store = new Store(':memory:')
  const deny = t.mock.fn(() => assert.fail('识别项目不能调用模型或上传内容'))
  t.mock.method(globalThis, 'fetch', deny)
  const runtime = {name:'fixture', installed:true, version:'test'}
  const agents = nativeAgents({runtimes:{codex:runtime, antigravity:runtime}, startRun:deny, startWrite:deny})
  let toolAvailable = false
  const image = t.mock.fn(async () => 'found' as const)
  const app = await createApp({store, agents, dataDir, defaultProjectPath:project,
    environmentProbes:{trialImage:image,tools:async () => ({node:'found',npm:toolAvailable ? 'found' : 'missing'})}})
  try {
    const {id} = store.listProjects()[0]
    const url = '/api/projects/' + id + '/preparation'
    const save = (token: string) => app.inject({method:'POST',url,payload:{confirm:true,token}})
    const inspect = async (token?: string) => {
      const res = token ? await save(token) : await app.inject(url)
      assert.equal(res.statusCode,200,res.body)
      assert.doesNotMatch(res.body,/PRIVATE_|probe\.cjs --|node probe/)
      const plan = res.json<ProjectPreparation>()
      assert.equal(plan.profile?.status,'identified')
      assert.ok(plan.profile?.summary)
      const part = plan.profile.parts.find(item => item.dir === '.')
      assert.ok(part)
      assert.ok(!JSON.stringify(plan.profile).includes(JSON.stringify(project).slice(1,-1)))
      return {plan,part}
    }

    // 若识别器误跑了任何已声明的脚本，探针会在临时项目里留下标记。
    const script = 'node probe.cjs --PRIVATE_SCRIPT'
    const manifest = (scripts: Record<string,string>) => writeFile(join(project,'package.json'),
      JSON.stringify({name:'PRIVATE_LABEL', packageManager:'npm@10.0.0', dependencies:{vite:'^5.0.0'},
        scripts:{...scripts,PRIVATE_SHORTCUT:script,postinstall:script}}))
    await writeFile(join(project,'probe.cjs'),
      `require('node:fs').writeFileSync(require('node:path').join(__dirname,'ran.txt'),'ran')`)
    const local = 'API_KEY=PRIVATE_LOCAL_ONLY'
    await writeFile(join(project,'.env'),local)
    await manifest({dev:script})
    const first = await inspect()
    assert.equal(first.plan.kind,'initial')
    assert.ok(first.plan.token)
    assert.ok(first.plan.excluded.includes('.env'))
    assert.match(first.part.run ?? '', /\bnpm\b.*\bdev\b/)
    assert.ok(!first.part.test)
    assert.match(first.plan.profile!.environment!.items[0].detail,/没找到 npm/)
    // 只更新本机运行条件，不能改变已有保存清单或过期判断。
    toolAvailable = true
    const refreshed = await inspect()
    assert.equal(refreshed.plan.token,first.plan.token)
    assert.equal(refreshed.plan.profile?.environment?.items[0].status,'found')
    assert.equal(refreshed.plan.profile?.environment?.items[1].status,'attention')

    await manifest({start:script,test:script})
    const current = await inspect()
    assert.ok(current.plan.token)
    assert.notEqual(current.plan.token,first.plan.token)
    assert.match(current.part.run ?? '', /\bnpm\b.*\bstart\b/)
    assert.match(current.part.test ?? '', /\bnpm\b.*\btest\b/)
    assert.equal((await save(first.plan.token)).statusCode,409)
    assert.deepEqual((await readdir(project)).sort(),['.env','package.json','probe.cjs'])

    for (const result of [await inspect(current.plan.token),await inspect()]) {
      assert.equal(result.plan.kind,'ready')
      assert.deepEqual(result.part,current.part)
      assert.equal(result.plan.profile?.environment?.items[0].status,'found')
    }
    // 编辑中的配置可能暂时不是合法 JSON。识别失败不能阻止保存，也不能继续展示旧的入口。
    await writeFile(join(project,'package.json'), '{"name":"PRIVATE_UNFINISHED",')
    const changed = await app.inject(url)
    assert.equal(changed.statusCode,200)
    assert.doesNotMatch(changed.body,/PRIVATE_/)
    const partial = changed.json<ProjectPreparation>()
    assert.equal(partial.kind,'changes')
    assert.ok(partial.token)
    assert.equal(partial.profile?.status,'incomplete')
    assert.ok(partial.profile.parts.every(p => !p.run && !p.test))
    assert.deepEqual((await readdir(project)).sort(),['.env','.git','package.json','probe.cjs'])
    assert.equal(await readFile(join(project,'.env'),'utf8'),local)
    assert.deepEqual(store.tasks.list(id),[])
    assert.deepEqual(store.listSessions(),[])
    assert.equal(deny.mock.callCount(),0)
    assert.equal(image.mock.callCount(),0)
  } finally {
    await app.close()
    store.close()
  }
})
