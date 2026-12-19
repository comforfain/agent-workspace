import assert from 'node:assert/strict'
import test from 'node:test'
import {join} from 'node:path'
import {mkdir, mkdtempDisposable, readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {Children, createElement, isValidElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {createApp} from '../server/app.ts'
import {nativeAgents} from '../server/native-adapters.ts'
import {Store} from '../server/store.ts'
import {loadComponent} from './render-component.ts'
import type {ProjectFolderPicker} from '../server/project-folder-picker.ts'

const {AddProjectDialog, FolderPickerButton, FolderPickerHelp, ProjectStart, HomeTaskList, folderPath, currentProject, ProjectLocation, ProjectConflict, registerProject, ProjectDestination} =
  await loadComponent<typeof import('../web/project-start.tsx')>('web/project-start.tsx')
const root = {id:'a', name:'同名项目', path:'D:\\第一份\\同名项目'}
const other = {...root, id:'b', path:'D:\\第二份\\同名项目'}
const unused = (): never => assert.fail('不能主动打开窗口、添加项目或启动任务')

test('文件夹窗口启动时原按钮禁用，第二次点击不会取消；手动输入单独放在提示中', () => {
  const renderButton = (state?: Parameters<typeof FolderPickerButton>[0]['state']) =>
    renderToStaticMarkup(createElement(FolderPickerButton,{state,browse:unused}))
  const renderHelp = (state: Parameters<typeof FolderPickerHelp>[0]['state']) =>
    renderToStaticMarkup(createElement(FolderPickerHelp,{state,manual:unused}))
  assert.match(renderButton(), /type="button".*选择文件夹/)
  assert.match(renderButton('picking'), /disabled="".*aria-busy="true".*选择中/)
  assert.doesNotMatch(renderButton('picking'), /手动输入|submit/)
  assert.match(renderHelp('picking'), /role="status".*Windows.*type="button".*改用手动输入/)
  assert.match(renderHelp('manual'), /停止选择.*粘贴/)
  assert.match(renderHelp('cancelled'), /没有选文件夹.*重新选择/)
  assert.match(renderHelp('picked'), /已填入文件夹路径/)
  assert.doesNotMatch(renderButton('cancelled'), /disabled/)
  assert.doesNotMatch(renderButton('picked'), /disabled/)
  assert.match(renderButton('adding'), /disabled/)
})

test('恢复项目时尊重明确选择，记住的项目失效时不随便改成第一个项目', () => {
  const workspace = {projects:[root, other], defaultProjectPath:''}
  assert.equal(currentProject(null, null), undefined)
  assert.equal(currentProject(workspace, null), undefined)
  assert.equal(currentProject(workspace, 'b'), other)
  const targeted = {...workspace, defaultProjectPath:other.path}
  assert.equal(currentProject(targeted, null), other)
  assert.equal(currentProject(targeted, 'a'), root)
  assert.equal(currentProject(targeted, 'removed'), undefined)
})

test('粘贴 Windows 复制的路径时去掉成对引号，保留中文、空格和文件夹名称中的符号', () => {
  assert.equal(folderPath('  "D:\\我的 项目\\a & b"  '), 'D:\\我的 项目\\a & b')
  assert.equal(folderPath(" 'C:\\dev\\abc' "), 'C:\\dev\\abc')
  assert.equal(folderPath("D:\\dev\\user's files"), "D:\\dev\\user's files")
  assert.equal(folderPath('""'), '')
  assert.equal(folderPath('  /home/me/my files  '), '/home/me/my files')
})

test('首次使用提供打开项目、离线试用和可区分同名目录的入口，不依赖已登录的助手', () => {
  const render = (projects: typeof root[]) => renderToStaticMarkup(createElement(ProjectStart,
    {projects, onAdd:unused, onDemo:unused, onSelect:unused, onFind:unused, onEdit:unused, onTask:unused}))
  const empty = render([])
  assert.match(empty, /打开已有项目.*保存位置.*看看两版网页有什么不同.*不调用/)
  assert.match(empty, /改已有项目.*新建项目.*打开文件夹提问/)
  assert.doesNotMatch(empty, /发送消息|只读讨论|type="submit"/)
  const known = render([root,other])
  assert.match(known, /最近任务.*正在读取任务.*本地项目.*提问.*修改/)
  assert.ok(known.includes(root.path) && known.includes(other.path))
  assert.match(renderToStaticMarkup(createElement(ProjectLocation,{project:other})), /第二份/)
  const dialog = (canPick: boolean) => renderToStaticMarkup(createElement(AddProjectDialog,
    {canPick,onAdd:unused,onClose:unused}))
  assert.match(dialog(true), /新建项目.*选择文件夹.*添加项目.*添加并修改/)
  assert.doesNotMatch(dialog(false), /选择文件夹/)
  assert.match(dialog(false), /粘贴/)
})

test('新建项目默认填写名称和保存位置，也可以切换到已有空目录，修改项目可直接选同名目录', () => {
  const render = (mode: 'edit' | 'create' | 'empty') => renderToStaticMarkup(createElement(AddProjectDialog, {
    mode, projects:[root,other], onEdit:unused, canPick:true, onAdd:unused, onClose:unused,
  }))
  const edit = render('edit')
  assert.match(edit, /改已有项目.*第一份.*第二份.*或打开其他文件夹.*去写需求/)
  assert.equal(edit.match(/type="submit"/g)?.length,1)
  const fresh = render('create')
  assert.match(fresh, /新建项目.*aria-pressed="true".*新建文件夹.*使用已有空文件夹.*项目名称.*保存位置.*选择文件夹.*创建并写需求/)
  assert.doesNotMatch(fresh, /同名项目|添加并修改|先在电脑上建/)
  assert.match(fresh, /不会覆盖.*不会调用/)
  const empty = render('empty')
  assert.match(empty, /aria-pressed="true"[^>]*>使用已有空文件夹.*新项目的空文件夹.*去写需求/)
  assert.doesNotMatch(empty, /项目名称|保存位置|创建并写需求/)
  for (const html of [empty, edit]) assert.match(html, /确认前不会改文件或使用模型额度/)
  assert.match(fresh, /type="submit" value="create" disabled/)
  assert.match(edit, /type="submit" value="edit" disabled/)
})

test('新建前预览完整目标位置，保留盘符根、共享目录、内部空格和中文，错误名称不显示为可用路径', () => {
  const render = (parentPath:string, name='书单 & 笔记') =>
    renderToStaticMarkup(createElement(ProjectDestination,{parentPath,name}))
  for (const path of ['D:\\','D:\\项目','D:\\项目\\','\\\\主机\\共享\\','/home/user/','/']) {
    const separator = path.startsWith('/') ? '/' : '\\'
    assert.ok(render(path).includes(path.replace(/[\\/]$/,'') + separator + '书单 &amp; 笔记'),path)
  }
  for (const name of ['', '..', 'A/B', 'aux.txt', '项目.']) assert.doesNotMatch(render(root.path,name),/同名项目/)
  for (const parent of ['', 'D:', '项目', '\\文件夹', '\\\\server', '\\\\?\\C:\\项目']) {
    assert.doesNotMatch(render(parent),/书单/)
  }
})

test('新建选到其他项目后明确展示路径，必须另点按钮才能改为修改', () => {
  const html = renderToStaticMarkup(createElement(ProjectConflict, {
    message:'这个文件夹已有内容。', path:root.path, disabled:false, retry:unused, edit:unused,
  }))
  assert.ok(html.includes(root.path))
  assert.match(html, /role="alert".*已有内容.*type="button".*改为修改已有项目.*type="button".*重新选择/)
  assert.doesNotMatch(html,/type="submit"/)
})

test('两种新建方式只访问对应入口，旧后台未更新时不会自动改为添加已有项目', async t => {
  const urls:string[] = []
  t.mock.method(globalThis,'fetch',async (url:string) => {
    urls.push(url)
    return url.endsWith('/projects') ? Response.json(root) : Response.json({error:'旧服务'}, {status:404})
  })
  await assert.rejects(registerProject({mode:'empty',path:root.path}), /重启工作台/)
  await assert.rejects(registerProject({mode:'create',parentPath:'D:\\第一份',name:root.name}), /重启工作台/)
  assert.deepEqual(urls,['/api/projects/from-empty','/api/projects/create'])
  for (const mode of ['open','edit'] as const) assert.deepEqual(await registerProject({mode,path:root.path}),root)
  assert.deepEqual(urls.slice(2),['/api/projects','/api/projects'])
})

test('自动建目录只发送名称和保存位置，重名不打开父目录，断线不自动重新创建', async t => {
  const request = {mode:'create' as const, parentPath:'D:\\第一份', name:root.name}
  const calls:string[] = []
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit) => {
    calls.push(url)
    assert.deepEqual(JSON.parse(String(init.body)), {parentPath:request.parentPath,name:request.name})
    if (calls.length === 1) return Response.json({error:'已经存在同名文件夹。'},{status:409})
    if (calls.length === 2) throw new TypeError('Failed to fetch')
    return Response.json(root,{status:201})
  })
  await assert.rejects(registerProject(request),{status:409,message:/同名文件夹/})
  await assert.rejects(registerProject(request),/项目列表/)
  assert.deepEqual(await registerProject(request),root)
  assert.deepEqual(calls,Array(3).fill('/api/projects/create'))
})

test('新建冲突保留后端提示和错误状态，不重放登记请求', async t => {
  const calls:string[] = []
  t.mock.method(globalThis,'fetch',async (url:string) => {
    calls.push(url)
    return Response.json({error:'这个文件夹已经添加到工作台。'},{status:409})
  })
  await assert.rejects(registerProject({mode:'empty',path:root.path}),{status:409,message:/已经添加/})
  assert.deepEqual(calls,['/api/projects/from-empty'])
})

test('首页任务标注所属位置和进度，有项目没读到时仍能打开其他任务并重试', () => {
  const render = (failed:number, active:boolean) => renderToStaticMarkup(createElement(HomeTaskList, {
    loading:false, failed, retry:unused, locations:new Map([[root.id,'第一份']]), onTask:unused,
    tasks:active ? [{id:'t',title:'调整 <清单>', project:root, group:'running', status:'正在检查', createdAt:'2026-04-01'}] : [],
  }))
  assert.match(render(1,true), /调整 &lt;清单&gt;.*同名项目 · 第一份.*正在检查.*1 个项目.*重试/)
  assert.doesNotMatch(render(2,false), /还没有任务/)
  assert.match(render(0,false), /还没有任务/)
})

test('首页筛选使用按钮显示数量和选中状态，不会自动切换项目', () => {
  const render = (attention:boolean) => renderToStaticMarkup(createElement(HomeTaskList,{
    tasks:[{project:root,id:'t',title:'清空筛选',group:attention ? 'attention' : 'other',status:'等你确认',createdAt:'2026-04-01'}],
    locations:new Map(),loading:false,failed:0,retry:unused,onTask:unused,
    view:{filter:'attention',limit:3},onView:unused,
  }))
  assert.match(render(true),/按任务状态筛选.*aria-pressed="true" data-group="attention".*待处理.*清空筛选.*等你确认/)
  assert.match(render(false),/没有待处理的任务.*查看全部/)
  assert.doesNotMatch(render(false),/清空筛选/)
})

test('首页待办优先覆盖前三条以外的旧任务，提醒打开后能做什么，切换顺序不触发任务操作',()=>{
  const rows = ['最近','新任务','第三条','早先失败','旧版待选','检查中','另一个运行中','仍在运行'].map((title,i)=>({
    project:root,id:String(i),title,createdAt:'2026-04-01',status:'状态'+i,nextStep:'具体建议'+i,
    group: (['applied','other','other','attention','decision','running','running','running'] as const)[i],
  }))
  const show = (priority:boolean) => renderToStaticMarkup(createElement(HomeTaskList,{
    tasks:rows,locations:new Map(),loading:false,failed:0,retry:unused,onTask:unused,onView:unused,
    view:{filter:'all',limit:3,priority},
  }))
  assert.match(show(true),/待办优先.*检查中.*具体建议5.*早先失败.*具体建议3.*旧版待选/)
  assert.doesNotMatch(show(true),/具体建议0/)
  assert.doesNotMatch(show(true),/具体建议6|具体建议7/)
  assert.match(show(false),/具体建议0.*具体建议1.*具体建议2/)
})

test('首页说明哪些同名项目读不全，失败或重试中不会把未知总数显示成零',()=>{
  const show = (loading:boolean)=>renderToStaticMarkup(createElement(HomeTaskList,{
    tasks:[],locations:new Map([[root.id,'甲目录']]),loading,failed:loading?0:1,failedProjects:loading?[]:[root],
    retry:unused,onTask:unused,onView:unused,
  }))
  assert.match(show(false),/同名项目 · 甲目录.*重试/)
  for (const html of [show(false),show(true)]) assert.doesNotMatch(html,/还没有任务|全部<span>0|待处理<span>0/)
})

test('首页按等你决定和已采用筛选同名任务，只打开命中的项目，空结果可回到全部', () => {
  const tasks = [
    {project:root,id:'one',title:'修改列表',group:'decision' as const,status:'等你选方案',createdAt:'2026-04-01'},
    {project:other,id:'two',title:'修改列表',group:'applied' as const,status:'已采用',createdAt:'2026-04-02'},
  ]
  for (const filter of ['decision','applied'] as const) {
    const opened:string[] = []
    const props:Parameters<typeof HomeTaskList>[0] = {
      locations:new Map(),loading:false,failed:0,retry:unused,onView:unused,tasks,
      onTask:(project,id) => opened.push(project.id + '/' + id),view:{filter,limit:3},
    }
    const list = HomeTaskList(props)
    const html = renderToStaticMarkup(list)
    assert.match(html,/全部<span>2.*进行中<span>0.*等你决定<span>1.*待处理<span>0.*已采用<span>1.*其他<span>0/)
    assert.match(html,new RegExp('aria-pressed="true" data-group="' + filter + '"'))
    assert.match(html,new RegExp('class="home-task"[^>]*data-group="' + filter + '"'))
    assert.equal((html.match(/class="home-task"/g) ?? []).length,1)
    Children.forEach(list.props.children, child => {
      if (isValidElement<{onClick:()=>void}>(child) && child.type === 'button') child.props.onClick()
    })
    assert.deepEqual(opened,[filter === 'decision' ? 'a/one' : 'b/two'])
    const empty = renderToStaticMarkup(HomeTaskList({...props,tasks:[]}))
    assert.match(empty,filter === 'decision' ? /没有等你决定的任务.*查看全部/ : /没有已采用的任务.*查看全部/)
    assert.doesNotMatch(empty,/还没有任务。写好需求/)
  }
})

test('同名项目、同名任务按各自的项目和任务编号打开', () => {
  const viewed: string[] = []
  const list = HomeTaskList({
    tasks:[other,root].map(project => ({project, id:project.id + '-task', title:'修复列表',
      group:'other' as const, status:'查看任务', createdAt:'2026-04-01'})),
    locations:new Map(), loading:false, failed:0, retry:unused,
    onTask:(project,id) => viewed.push(project.id + '/' + id),
  })
  Children.forEach(list.props.children, child => {
    if (isValidElement<{onClick:()=>void}>(child) && child.type === 'button') child.props.onClick()
  })
  assert.deepEqual(viewed,['b/b-task','a/a-task'])
})

async function fixture(pickFolder?: ProjectFolderPicker, defaultProjectPath?: string) {
  const store = new Store(':memory:')
  const fake = {name:'test',installed:false,version:null}
  const agents = nativeAgents({runtimes:{codex:fake,antigravity:fake}, startRun:unused, startWrite:unused})
  const app = await createApp({store, agents, defaultProjectPath, pickFolder})
  return {app,store, async [Symbol.asyncDispose]() {await app.close();store.close()}}
}
const headers = {host:'127.0.0.1:9899',origin:'http://127.0.0.1:9899'}
const pick = {method:'POST',url:'/api/projects/pick-folder',headers,payload:{confirmPick:true}} as const

test('从零开始要求全新空目录，冲突不登记，明确改为修改时仍能打开已有项目', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(),'aw-from-empty-'))
  const empty = join(temp.path,'新项目')
  await mkdir(empty)
  await using f = await fixture()
  const add = (path:string, fresh=true) => f.app.inject({
    method:'POST',url:fresh ? '/api/projects/from-empty' : '/api/projects',headers,payload:{path},
  })
  const nonEmpty=await add(temp.path)
  assert.equal(nonEmpty.statusCode,409,nonEmpty.body)
  assert.match(nonEmpty.json().error,/已有内容/)
  assert.deepEqual(f.store.listProjects(),[])
  const results = await Promise.all([add(empty),add(empty)])
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[201,409])
  assert.match(results.find(r=>r.statusCode===409)!.json().error,/已经添加/)
  const created = results.find(r=>r.statusCode===201)!.json()
  assert.deepEqual(f.store.listProjects().map(project=>({...project})),[created])
  assert.deepEqual((await add(empty,false)).json(),created)
  assert.equal((await add(temp.path,false)).statusCode,201)
  assert.deepEqual(await readdir(empty),[])
  assert.deepEqual(f.store.listSessions(),[])
  assert.deepEqual(f.store.tasks.list(created.id),[])
})

test('Windows 手填目录和系统选择都拒绝缺少盘符的路径', {skip:process.platform !== 'win32'}, async () => {
  const withoutDrive = process.cwd().slice(2)
  await using f = await fixture(async()=>withoutDrive)
  for (const url of ['/api/projects','/api/projects/from-empty']) {
    for (const path of [withoutDrive,'docs','C:','C:docs','/docs']) {
      const r = await f.app.inject({method:'POST',url,headers,payload:{path}})
      assert.equal(r.statusCode,400,path)
      assert.match(r.json().error,/完整.*路径/)
    }
  }
  assert.equal((await f.app.inject(pick)).statusCode,400)
  assert.deepEqual(f.store.listProjects(),[])
})

test('空工作台不登记自身目录，选择路径也不会添加项目或建立会话', async () => {
  let count = 0
  await using f = await fixture(async () => ++count === 1 ? null : process.cwd())
  const first = (await f.app.inject('/api/state')).json()
  assert.deepEqual(first.projects, [])
  assert.equal(first.canPickFolder, true)
  assert.equal(first.canCheckResult, false)
  assert.deepEqual((await f.app.inject(pick)).json(), {path:null})
  const selected = await f.app.inject(pick)
  assert.equal(selected.statusCode, 200)
  assert.equal(selected.headers['cache-control'], 'no-store')
  assert.equal(selected.json().path, process.cwd())
  assert.deepEqual(f.store.listProjects(), [])
  assert.deepEqual(f.store.listSessions(), [])
  const added = await f.app.inject({method:'POST',url:'/api/projects',headers,payload:selected.json()})
  assert.equal(added.statusCode,201)
  assert.equal(f.store.listProjects().length,1)
  assert.equal(f.store.tasks.list(added.json().id).length,0)
})

test('不接收外部网页、未确认及夹带目录的选取请求；返回的路径必须是可用目录', async () => {
  let count = 0
  await using f = await fixture(async () => {count++;return join(process.cwd(),'package.json')})
  for (const origin of [undefined, 'https://example.com','http://127.0.0.1:1234']) {
    const reply = await f.app.inject({...pick,headers:origin ? {...headers,origin} : {host:headers.host}})
    assert.equal(reply.statusCode,403)
  }
  for (const payload of [{confirmPick:false},{confirmPick:true,path:'D:\\'},{}]) {
    assert.equal((await f.app.inject({...pick,payload})).statusCode,400)
  }
  assert.equal(count,0)
  assert.equal((await f.app.inject(pick)).statusCode,400)
  assert.equal(count,1)
  const file = await f.app.inject({method:'POST',url:'/api/projects',headers,payload:{path:join(process.cwd(),'package.json')}})
  assert.equal(file.statusCode,400)
  assert.match(file.json().error,/文件夹/)
  assert.deepEqual(f.store.listProjects(),[])
})

test('不支持系统窗口时保留手填入口，指定启动目录时照常登记', async () => {
  await using f = await fixture(undefined,process.cwd())
  const state = (await f.app.inject('/api/state')).json()
  assert.equal(state.projects.length,1)
  assert.equal(state.projects[0].path, state.defaultProjectPath)
  assert.equal(state.canPickFolder,false)
  assert.equal((await f.app.inject(pick)).statusCode,409)
})

test('关闭工作台时取消未完成的文件夹选择', {timeout:5000}, async () => {
  const ready = Promise.withResolvers<AbortSignal>()
  await using f = await fixture(signal => new Promise(done => {
    ready.resolve(signal)
    signal.addEventListener('abort', () => done(null), {once:true})
  }))
  const response = f.app.inject(pick).then(r => r.json())
  const signal = await ready.promise
  await f.app.close()
  assert.equal(signal.aborted,true)
  assert.deepEqual(await response,{path:null})
})
