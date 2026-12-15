import type {EnvironmentStatus, ProjectEnvironment} from '../shared/project-profile.ts'
import type {ProjectFacts} from './profile-reader.ts'
import {detectProjectTools} from './project-tools.ts'
import type {TrialImageStatus} from './project-trial-docker.ts'

export type RuntimePlan = {
  dir: string
  runtime: 'html' | 'tasks' | 'python' | 'node' | 'go' | 'cargo' | 'mvn' | 'gradle' | 'dotnet' | 'php'
  manager?: 'npm' | 'yarn' | 'pnpm' | 'bun'
}
export type EnvironmentProbes = {
  tools?: (names: readonly string[]) => ReturnType<typeof detectProjectTools>
  trialImage?: (signal: AbortSignal) => Promise<TrialImageStatus>
  desktop?: {available: () => Promise<boolean>; start: (signal: AbortSignal) => Promise<void>}
  onTrial?: (result: TrialImageStatus) => void
}
type Item = ProjectEnvironment['items'][number]
const labels = {go:'Go',cargo:'Rust 的 Cargo',dotnet:'.NET',php:'PHP',mvn:'Maven',gradle:'Gradle'}
const commonFolders = new Map([
  ['frontend','网页部分'],['backend','后台服务'],['server','服务端'],['client','客户端'],
])

function requiredTools({runtime,manager}: RuntimePlan, facts: ProjectFacts) {
  switch (runtime) {
    case 'html': return []
    case 'tasks':
    case 'python': return ['python','py','python3']
    case 'node': return !manager ? [] : manager === 'bun' ? ['bun'] : ['node',manager]
    case 'mvn': return facts.files.includes('mvnw.cmd') ? ['java'] : ['java','mvn']
    case 'gradle': return facts.files.includes('gradlew.bat') ? ['java'] : ['java','gradle']
    default: return [runtime]
  }
}

// 打开项目时的检查不能拖住保存。保留已经返回的结果，超时或读取失败的项目单独标明。
async function within<T>(probe: (signal: AbortSignal) => Promise<T>, fallback: T) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([new Promise<T>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(fallback) }, 2000)
    }),probe(controller.signal)])
  } catch { return fallback }
  finally { clearTimeout(timer) }
}

function trialItem(state: TrialImageStatus): Item {
  const label = '试用和 Python 补测'
  switch (state) {
    case 'found': return {label,status:'found',detail:'已连上本机 Docker，找到了合适的 Python 镜像。方案完成后还要核对文件。'}
    case 'no-image': return {label,status:'attention',detail:'已连上 Docker，没找到符合要求的 Python 镜像。请先在 Docker Desktop 核对本机镜像，再点「重新检查」。'}
    case 'unavailable': return {label,status:'attention',detail:'暂时连不上本机 Docker。需要试用时，先确认 Docker Desktop 已启动，再点「重新检查」。'}
    case 'unsupported': return {label,status:'attention',detail:'这两项目前需要 Windows 电脑和 Docker Desktop。'}
    default: return {label,status:'unknown',detail:'暂时没能确认 Docker 和本机镜像的状态。可以继续写需求，稍后点「重新检查」。'}
  }
}

export async function projectEnvironment(plans: RuntimePlan[], facts: ProjectFacts[],
  probes: EnvironmentProbes = {}): Promise<ProjectEnvironment | undefined> {
  if (!plans.length) return
  const directories = new Map(facts.map(f => [f.dir,f]))
  const checks = plans.map(plan => {
    const part = directories.get(plan.dir)!
    return {plan,part,names:requiredTools(plan,part)}
  })
  const names = [...new Set(checks.flatMap(c => c.names))]
  const trial = plans.some(p => p.runtime === 'tasks' && p.dir === '.')
  const [tools,image] = await Promise.all([
    names.length ? within(() => (probes.tools ?? detectProjectTools)(names),{}) : undefined,
    trial && probes.trialImage ? within<TrialImageStatus>(probes.trialImage,'unknown') : undefined,
  ])
  const items: Item[] = []
  if (trial) {
    items.push(trialItem(image ?? 'unknown'))
    probes.onTrial?.(image ?? 'unknown')
  }

  for (const {plan:{dir,runtime,manager},part,names:needed} of checks) {
    const prefix = dir === '.' ? '' : (commonFolders.get(dir) ?? dir) + ' · '
    const add = (label:string,status:EnvironmentStatus,detail:string) =>
      items.push({label:prefix + label,status,detail})
    if (runtime === 'html') {
      add('网页首页','found','可以先用电脑浏览器查看。页面能否加载数据，还要看它是否需要后台服务。')
      continue
    }
    if (runtime === 'python' || runtime === 'tasks') {
      // 发现 py 或独立环境不等于原项目的 python 命令可以直接运行。
      const label = runtime === 'tasks' ? '直接在电脑上打开' : 'Python'
      const alt = tools?.py === 'found' ? 'py' : tools?.python3 === 'found' ? 'python3' : undefined
      if (tools?.python === 'found') add(label,'found','找到了 Python。版本和项目需要的配套软件还要在运行时确认。')
      else if (alt) add(label,'unknown','找到了 ' + alt + '，还要核对能不能用项目指定的 python 命令启动。')
      else if (part.hasVenv) add(label,'unknown','有项目自己的 Python 环境目录，还要核对里面的程序能否使用。')
      else if (needed.every(n => tools?.[n] === 'missing')) {
        add(label,'attention','没找到 Python。直接启动前需先确认电脑上是否装好 Python。')
      } else add(label,'unknown','工作台没能确认 Python 的位置。直接启动前请先核对安装位置。')
      if (runtime === 'tasks' && part.files.includes('tests/test_web_ui_races.js')) {
        add('网页脚本检查','found','找到了网页测试文件。这项检查不用 Docker，方案完成后会再核对文件版本。')
      }
      if (runtime === 'python' && (part.hasVenv || part.python.length || part.files.some(f =>
        ['requirements.txt','Pipfile','pyproject.toml'].includes(f)))) {
        if (part.hasVenv) add('项目自己的环境','found','看到了独立环境目录，还没确认里面的软件是否齐全。')
        else add('配套软件','unknown','没看到独立环境目录。项目也可能使用电脑上已有的环境，运行前需要核对。')
      }
      continue
    }
    if (runtime === 'node' && !manager) {
      add('启动工具','unknown','项目设置不完整或有冲突，请先核对项目说明。')
      continue
    }
    const title = runtime === 'node' ? '启动工具' : labels[runtime]
    const missing = needed.filter(name => tools?.[name] === 'missing')
    const uncertain = needed.filter(name => !tools?.[name] || tools[name] === 'unknown')
    if (missing.length) add(title,'attention','没找到 ' + missing.join('、') + '。请先核对是否已安装，或工作台能否找到它。')
    else if (uncertain.length) add(title,'unknown','还没确认 ' + uncertain.join('、') + ' 的位置。请核对安装位置后重新检查。')
    else add(title,'found','找到了 ' + needed.map(n => n === 'node' ? 'Node.js' : n).join('、') + '。实际使用时还要核对版本。')
    if (runtime === 'node' && part.manifest?.dependencies.length) {
      if (part.hasNodeModules || facts[0].hasNodeModules) {
        add('配套软件','found','看到了依赖目录，还没确认其中的软件是否齐全。')
      } else if (manager === 'yarn') {
        add('配套软件','unknown','这个项目可能用 Yarn 的其他方式管理依赖，运行前要再确认。')
      } else {
        add('配套软件','attention','没看到项目的依赖目录。第一次运行前可能需要按项目说明安装配套软件。')
      }
    }
  }
  const attention = items.find(item => item.status === 'attention')
  const uncertain = items.some(item => item.status === 'unknown')
  const status = attention ? 'attention' : uncertain ? 'unknown' : 'found'
  const summary = attention ? '可以继续写需求。请展开「运行前检查」，查看「' + attention.label + '」还缺什么。'
    : uncertain ? '有些运行条件还没确定，可以先写需求，稍后再检查。'
    : trial ? '找到了本机试用所需的环境。改完后，工作台会再核对方案文件。'
    : plans.every(p => p.runtime === 'html') ? '找到了网页首页，可以先用电脑浏览器查看。'
    : '找到了项目用到的工具。程序能否正常运行，还要实际试过才知道。'
  return {summary,status,items}
}
