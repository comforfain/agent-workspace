import type {ProjectPart, ProjectProfile} from '../shared/project-profile.ts'
import {readProjectFacts, type ProjectFacts} from './profile-reader.ts'
import {projectEnvironment, type EnvironmentProbes, type RuntimePlan} from './project-environment.ts'

type Manager = 'npm' | 'pnpm' | 'yarn' | 'bun'
type Found = ProjectPart & RuntimePlan & {check?:string}
const locks: Record<Manager,string[]> = {
  npm:['package-lock.json','npm-shrinkwrap.json'], pnpm:['pnpm-lock.yaml'],
  yarn:['yarn.lock'], bun:['bun.lock','bun.lockb'],
}
const pageCheck = '在电脑浏览器中打开改过的页面，实际操作主要按钮和表单，检查空内容和出错时的提示。'
const codeCheck = '检查本次修改涉及的正常操作、边界情况和错误处理，确认原有功能仍能使用。'
const unknownCheck = '先核对项目说明，找到启动和测试方式。无法验证的地方请说明原因和手动检查步骤。'
const unfinished = '只识别出一部分文件。可以继续写需求，没确定的启动和检查方式需要再核对。'

function manager(facts: ProjectFacts): Manager | 'conflict' | undefined {
  const names = (Object.keys(locks) as Manager[]).filter(name => locks[name].some(f => facts.files.includes(f)))
  const declared = facts.manifest?.manager
  if (declared && Object.hasOwn(locks,declared) && !names.includes(declared)) names.push(declared)
  return names.length > 1 ? 'conflict' : names[0]
}

function nodePart(facts: ProjectFacts, root: ProjectFacts): Found | undefined {
  const {dir,manifest,invalidPackage} = facts
  if (!manifest) return invalidPackage ? {dir,runtime:'node',title:'Node.js 项目',note:'没能看清 package.json 里的设置，暂时无法确认启动和测试方式。'} : undefined
  const deps = new Set(manifest.dependencies)
  const stack = deps.has('next') ? 'Next.js' : deps.has('nuxt') ? 'Nuxt' : deps.has('@angular/core') ? 'Angular'
    : deps.has('astro') ? 'Astro' : deps.has('vue') ? 'Vue' : deps.has('react') ? 'React'
    : deps.has('svelte') ? 'Svelte' : undefined
  const web = stack || deps.has('vite')
  const service = deps.has('fastify') || deps.has('express') || deps.has('@nestjs/core') || deps.has('koa')
  const title = deps.has('electron') ? 'Electron 桌面程序'
    : web ? [stack, deps.has('vite') && 'Vite'].filter(Boolean).join(' + ') + (service ? ' 网页和服务' : ' 网页')
    : service ? 'Node.js 服务' : 'Node.js 项目'
  const check = web && service ? '在电脑上试用改过的页面，确认能正常读取和保存数据，服务出错时有清楚的提示。' : web ? pageCheck : codeCheck
  const tool = manager(facts) ?? manager(root) ?? 'npm'
  if (tool === 'conflict') return {dir,title,runtime:'node',check,note:'文件里出现了多种依赖管理工具，先核对项目说明，再决定用哪种方式启动。'}
  // 只组合固定脚本名，不展示或拼接 package.json 中的命令、参数和项目名称。
  const scripts = new Set(manifest.scripts)
  function command(...names:string[]) {
    const name = names.find(n => scripts.has(n))
    if (!name) return
    return tool === 'npm' && (name === 'test' || name === 'start') ? 'npm ' + name : tool + ' run ' + name
  }
  const run = command('dev','start','serve')
  const test = command('test','test:unit','test:e2e')
  const build = command('build')
  const notes = []
  if (manifest.dependencies.length && !facts.hasNodeModules && !root.hasNodeModules && tool !== 'yarn') {
    notes.push('没看到本机的依赖目录，首次启动前可能需要准备依赖。')
  }
  if (!run) notes.push('没有找到常用启动脚本。')
  if (!test) notes.push('没有找到常用测试脚本。')
  return {dir,runtime:'node',manager:tool,title,run,test,build,check,note:notes.join('') || undefined}
}

function pythonPart(facts: ProjectFacts): Found | undefined {
  const {dir,files,python,hasVenv} = facts
  const has = (f:string) => files.includes(f)
  const jobs = dir === '.' && has('dns_rule_engine/web.py') && has('dns_rule_engine/web_ui.html')
  const tests = files.some(name => /^(?:(?:tests?|src)\/)?(?:test(?:s|_[^/]+)?|[^/]+_test)\.py$/.test(name))
  const pytest = python.includes('pytest') || has('pytest.ini') || has('conftest.py') || has('tests/conftest.py')
  if (!jobs && !tests && !pytest && !['pyproject.toml','requirements.txt','Pipfile','setup.py','manage.py','app.py',
    'main.py','__main__.py','src/main.py'].some(has)) return
  const django = has('manage.py') && python.includes('django')
  const web = django ? 'Django' : python.includes('fastapi') ? 'FastAPI' : python.includes('flask') ? 'Flask'
    : python.includes('streamlit') ? 'Streamlit' : undefined
  const test = pytest ? 'python -m pytest' : jobs && files.some(f => /^tests\/test_[^/]+\.py$/.test(f))
    ? 'python -m unittest discover -s tests' : undefined
  if (jobs) return {
    dir,runtime:'tasks',title:'Python 任务管理页面',test,
    run:has('start.cmd') ? 'start.cmd' : has('dns_rule_engine/__main__.py') ? 'python -m dns_rule_engine serve' : undefined,
    note:'改完后，工作台会再核对这版能否用示例任务试用。项目自带的测试需要单独确认才会运行。',
    check:'用示例任务检查搜索、组合筛选和清空筛选。列表加载慢时仍要显示进度，旧结果晚到时不能覆盖新结果。',
  }
  const run = django ? 'python manage.py runserver' : web === 'Flask' && has('app.py') ? 'python -m flask --app app run'
    : web === 'Streamlit' && has('app.py') ? 'python -m streamlit run app.py'
    : !web && has('main.py') ? 'python main.py' : !web && has('app.py') ? 'python app.py' : undefined
  const notes = []
  if (!hasVenv && (has('requirements.txt') || has('pyproject.toml'))) notes.push('启动前请确认 Python 环境和所需依赖。')
  if (!run) notes.push('没找到明确的启动入口。')
  if (tests && !test) notes.push('看到了测试文件，还需要核对该用哪种工具运行。')
  return {dir,runtime:'python',title:web ? web + ' · Python' : 'Python 项目',run,test,note:notes.join('') || undefined,
    check:web ? '检查修改过的页面或接口，确认正常输入、缺少内容和异常输入都能得到预期结果。' : codeCheck}
}

function detect(facts: ProjectFacts, root: ProjectFacts) {
  const {files,dir} = facts
  const has = (name:string) => files.includes(name)
  const result: Found[] = []
  const node = nodePart(facts,root)
  const python = pythonPart(facts)
  if (node) result.push(node)
  if (python) result.push(python)
  if (has('go.mod')) result.push({dir,runtime:'go',title:'Go 项目',run:has('main.go') ? 'go run .' : undefined,test:'go test ./...',build:'go build ./...'})
  if (has('Cargo.toml')) result.push({dir,runtime:'cargo',title:'Rust 项目',run:has('src/main.rs') ? 'cargo run' : undefined,test:'cargo test',build:'cargo build'})
  if (has('pom.xml')) {
    const mvn = has('mvnw.cmd') ? '.\\mvnw.cmd' : 'mvn'
    result.push({dir,runtime:'mvn',title:'Java · Maven',test:mvn + ' test',build:mvn + ' package'})
  }
  if (has('build.gradle') || has('build.gradle.kts')) {
    const gradle = has('gradlew.bat') ? '.\\gradlew.bat' : 'gradle'
    result.push({dir,runtime:'gradle',title:'Gradle 项目',test:gradle + ' test',build:gradle + ' build'})
  }
  const dotnet = files.filter(name => /^[^/]+\.(?:slnx?|csproj|fsproj|vbproj)$/i.test(name))
  if (dotnet.length) result.push(dotnet.length === 1 ? {dir,runtime:'dotnet',title:'.NET 项目',test:'dotnet test',build:'dotnet build'}
    : {dir,runtime:'dotnet',title:'.NET 项目',note:'这个文件夹里有多个工程，请先确认要检查哪一个。'})
  if (has('composer.json') || has('index.php')) result.push({dir,runtime:'php',title:'PHP 项目',run:has('artisan') ? 'php artisan serve' : undefined,
    test:has('artisan') ? 'php artisan test' : undefined})
  const html = ['index.html','index.htm','public/index.html'].find(has)
  if (!result.length && html) result.push({dir,runtime:'html',title:'静态网页',run:html,check:pageCheck,
    note:'可以先查看首页。如果页面需要调用接口，还要确认本机服务能否启动。'})
  return result
}

const identify = (parts: ProjectFacts[]) => parts.flatMap(item => detect(item,parts[0]))

export function describeProject(parts: ProjectFacts[], partial: boolean, empty = false, found = identify(parts)): ProjectProfile {
  const incomplete = partial || parts.some(item => item.invalidPackage) || found.length > 8
  if (!found.length) {
    const root = parts[0]
    const looksEmpty = root && (root.hasFiles === false || (root.hasFiles === undefined && empty && !root.files.length))
    if (!incomplete && parts.length === 1 && looksEmpty) {
      return {status:'empty',summary:'还没有现成的程序。直接写想做的功能就行。',parts:[],
        advice:['请提供适合这台电脑的启动说明，并验证从第一次打开到完成主要操作的过程。']}
    }
    return {status:incomplete ? 'incomplete' : 'unknown',parts:[],
      summary:incomplete ? '有些文件没能核对。可以继续写需求，也可以重新检查。' : '还没找到常见的项目入口。可以继续写需求，或补充平时怎么打开程序。',
      advice:[unknownCheck]}
  }
  const chosen = found.slice(0,8)
  const runnable = chosen.some(p => p.run)
  const testable = chosen.some(p => p.test)
  const advice = new Set<string>()
  if (chosen.length > 1) advice.add('说明这次涉及哪些部分，分别检查修改处，再验证它们一起使用时是否正常。')
  for (const part of chosen) advice.add(part.check ?? codeCheck)
  if (chosen.some(p => p.build)) advice.add('确认改动后的程序可以正常构建。如果构建失败，说明失败在哪一步。')
  if (testable) advice.add('核对项目自带的测试，分别说明通过、失败和未运行的部分。不要把没跑的测试算作通过。')
  else advice.add('列出可以在本机重复操作的检查步骤和预期结果。')
  if (chosen.some(p => !p.run) || incomplete) advice.add(unknownCheck)
  const summary = incomplete ? unfinished
    : chosen.length > 1 ? '项目分成好几个部分。展开后可以分别查看，没找到的启动或测试方式还需要核对。'
    : runnable && testable ? '找到了启动和测试方式。可以把建议加入下方的检查要求。'
    : runnable ? '找到了启动入口。还没确认自动测试方式，建议先检查主要操作。'
    : testable ? '找到了测试方式。启动入口还需要核对。' : '可以继续写需求。还需要核对这个项目平时怎么运行和检查。'
  return {status:incomplete ? 'incomplete' : 'identified',summary,advice:[...advice],
    parts:chosen.map(({check:_,runtime:_runtime,manager:_manager,...part}) => part)}
}

export async function projectProfile(root: string, excluded: readonly string[], empty: boolean, probes?: EnvironmentProbes) {
  try {
    const {parts, partial} = await readProjectFacts(root,excluded)
    const found = identify(parts)
    const profile = describeProject(parts,partial,empty,found)
    if (profile.parts.length) {
      // 系统工具的检查结果仅作提示，不参与保存、确认或执行命令的判断。
      profile.environment = await projectEnvironment(found.slice(0,profile.parts.length),parts,probes).catch(() => undefined)
    }
    return profile
  } catch {
    // 项目识别是额外提示。读取失败不能阻塞准备流程或改变保存清单。
    return describeProject([],true)
  }
}
