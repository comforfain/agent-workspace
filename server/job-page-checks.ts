import {getQuickJS} from 'quickjs-emscripten'
import {trialEngine, type TrialNode, type TrialPatch, type TrialSeed} from '../shared/trial-engine.ts'
import type {LocalCheck} from '../shared/local-checks.ts'

const cases = {
  'jobs-list': ['任务列表', '6 条示例任务都能看到。', '列表没有完整显示 6 条示例任务。', '核对列表的加载、显示和总数。'],
  'jobs-search': ['搜索任务', '输入编号或任务信息，都能找到对应记录。', '按编号或任务信息搜索时，结果和预期不同。', '搜索编号和任务信息时，忽略大小写和首尾空格。'],
  'jobs-filter': ['组合筛选', '状态、类型和搜索词可以一起用。', '同时选几个条件后，显示的任务不对。', '只显示同时符合状态、类型和搜索词的任务。'],
  'jobs-empty': ['没有匹配项', '找不到任务时，列表清空并给出提示。', '找不到任务时，旧任务没有清空或缺少提示。', '清空不匹配的记录，并告诉用户没有匹配的任务。'],
  'jobs-reset': ['清空筛选', '清掉搜索词和两个筛选条件后，6 条任务都回来了。', '清掉筛选条件后，没能看到全部任务。', '清除全部条件时，从完整列表重新显示任务。'],
  'jobs-submit': ['运行演示', '模拟任务完成后，页面显示完成，两个运行按钮都能再点。', '模拟运行后没有显示完成，或按钮不能再点。', '核对演示任务的提交、进度查询和按钮恢复。'],
  'jobs-progress': ['列表加载慢', '列表还没加载好时，也能看到任务完成并再次运行。', '任务列表迟迟没有返回时，页面没能及时显示完成或恢复运行按钮。', '单独刷新任务列表，别等列表返回才查进度。忽略晚到的旧结果。'],
  'jobs-order': ['旧结果晚到', '先发出的列表晚到，已经完成的任务仍然显示完成。', '旧列表晚到后，已经完成的任务消失了或又显示为进行中。', '只显示最新一次刷新得到的列表，忽略之前的迟到结果。'],
}
type CaseId = keyof typeof cases
type Mode = 'normal' | 'progress' | 'order'
type Check = (id: CaseId, ok: boolean) => void
type Engine = Awaited<ReturnType<typeof getQuickJS>>
type Page = {seeds: TrialSeed[]; script: string; options: Map<string, Set<string>>}
const probe = '__aw_job_check'
const sample = 'abcd0123456789ab0123456789abcdef'

// 仅接受单个内联脚本的实验任务页。只提取交互需要的控件，不加载样式、图片或外部脚本。
function pageFrom(html: string): Page | undefined {
  if (html.length > 1024 * 1024 || Buffer.byteLength(html) > 1024 * 1024) return
  const doc = html.replace(/<!--[\s\S]*?-->/g, '')
  const blocks = [...doc.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
  if (blocks.length !== 1 || !/^\s*(?:type\s*=\s*["'](?:application|text)\/javascript["'])?\s*$/i.test(blocks[0][1])) return
  const script = blocks[0][2]
  if (!script.trim() || Buffer.byteLength(script) > 240 * 1024) return
  const markup = doc.replace(blocks[0][0], '').replace(/<(style|template|noscript|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  const ids = new Set([probe])
  const seeds: TrialSeed[] = []
  const options = new Map<string, Set<string>>()
  let select: TrialSeed | undefined
  for (const [, closing, name, attrs] of markup.matchAll(/<(\/?)([a-z][\w-]*)\b([^<>]{0,2048})>/gi)) {
    const tag = name.toLowerCase()
    if (tag === 'select') select = undefined
    if (closing) continue
    const value = /\svalue\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1]
    const hidden = /\shidden\b/i.test(attrs)
    const disabled = /\sdisabled\b/i.test(attrs)
    if (tag === 'option' && select && value !== undefined && !disabled && !hidden) {
      const values = options.get(select.id)!
      if (!values.size || /\sselected\b/i.test(attrs)) select.value = value
      values.add(value)
    }
    const id = /\sid\s*=\s*["']([\w-]{1,100})["']/i.exec(attrs)?.[1]
    if (!id) continue
    if (ids.has(id) || seeds.length >= 256) return
    ids.add(id)
    const seed = {id, tag, value: value ?? '', text:'', className:'', checked:false, hidden, disabled}
    if (tag === 'select' && (id === 'taskKind' || id === 'taskStatus')) {
      select = seed
      options.set(id, new Set())
    }
    seeds.push(seed)
  }
  return {seeds, script, options}
}

// 请求和返回值全部在 QuickJS 内构造。控制一次响应的先后顺序，不依赖计时器或真实服务。
function simulate(mode: Mode) {
  return `(() => {
    const probe = document.getElementById("${probe}"), id = "${sample}", mode = "${mode}"
    let submitted = false, finished = false, pending, fresh = false
    const response = (data, status = 200) => ({ok:true, status, json:async () => data})
    const mark = () => {
      probe.textContent = [submitted && "submitted", finished && "finished", pending && "pending", fresh && "fresh"]
        .filter(Boolean).join(" ")
    }
    probe.addEventListener("click", () => {
      if (pending) { pending(); pending = null; mark() }
    })
    globalThis.fetch = async (url, opts) => {
      const method = opts?.method ?? "GET"
      if (url === "/api/run" && method === "POST" && JSON.parse(opts.body).demo === true) {
        submitted = true
        mark()
        return response({job_id:id, status:"running", status_url:"/api/status/" + id}, 202)
      }
      if (method !== "GET") throw Error()
      if (url === "/api/archives") return response({archives:[]})
      if (url === "/api/status/" + id && submitted) {
        finished = true
        mark()
        return response({status:"success"})
      }
      if (url !== "/api/jobs") throw Error()
      const job = {id, kind:"demo", status:finished ? "success" : "running", message:finished ? "完成" : "处理中"}
      const result = response({jobs:submitted ? [job] : []})
      if (!pending && !finished && ((mode === "progress" && submitted) || (mode === "order" && !submitted))) {
        return new Promise(resolve => { pending = () => resolve(result); mark() })
      }
      if (finished) { fresh = true; mark() }
      return result
    }
  })();\n`
}

function support(page?: Page) {
  const tags = new Map(page?.seeds.map(item => [item.id, item.tag]))
  const list = tags.get('taskSearch') === 'input' && tags.get('taskStatus') === 'select' && tags.get('taskKind') === 'select' &&
    ['taskCount','taskList','taskHint'].every(id => tags.has(id))
  const demo = tags.get('demo') === 'button' && tags.get('run') === 'button' && tags.has('statusTitle')
  return {list, demo}
}

export function jobPageSupport(html: string) {
  return support(pageFrom(html))
}

function session(engine: Engine, page: Page, mode?: Mode) {
  const seeds = [...page.seeds, {id:probe, tag:'button', value:'', checked:false, hidden:false, disabled:false, text:'', className:''}]
  const run = trialEngine(engine, (mode ? simulate(mode) : '') + page.script, seeds, !mode)
  const state = new Map<string, TrialPatch>(seeds.map(seed => [seed.id, {...seed}]))
  const get = (id: string) => state.get(id)!
  function send(id?: string, value = '', type: 'click' | 'input' = 'input') {
    for (const patch of run(id ? {id, value, type, checked:false} : null)) {
      const row = get(patch.id)
      if ('text' in patch) delete row.children
      Object.assign(row, patch)
    }
  }
  return {get, send, close: run.dispose}
}

function text(node: TrialNode): string {
  return node.text + node.children.map(text).join('')
}

function checkList(engine: Engine, page: Page, check: Check) {
  const {get, send, close} = session(engine, page)
  const matches = (...wanted: number[]) => {
    const rows = get('taskList').children?.map(text) ?? []
    const count = get('taskCount').text?.match(/(\d+)\s*\/\s*(\d+)/)
    return !get('taskList').hidden && rows.length === wanted.length && Number(count?.[1]) === wanted.length &&
      count?.[2] === '6' && wanted.every(n => rows.some(row => row.includes('demo-00' + n)))
  }
  try {
    send()
    check('jobs-list', matches(1,2,3,4,5,6))
    send('taskSearch', ' DEMO-004 ')
    const byId = matches(4)
    send('taskSearch', '输入格式错误')
    check('jobs-search', !get('taskSearch').disabled && !get('taskSearch').hidden && byId && matches(5,6))
    send('taskSearch', '')
    send('taskStatus', 'success')
    const byStatus = matches(3,4)
    send('taskKind', 'upload')
    const byKind = matches(4)
    send('taskSearch', '003')
    const excluded = matches()
    send('taskSearch', '004')
    const found = matches(4)
    send('taskSearch', '')
    send('taskStatus', 'failed')
    const failed = matches(6)
    send('taskKind', 'demo')
    send('taskStatus', 'running')
    // 隔离脚本能直接设置值，所以还要确认下拉框真的提供了这些选项。
    const enabled = (id: string, values: string[]) => !get(id).disabled && !get(id).hidden &&
      values.every(value => page.options.get(id)?.has(value))
    check('jobs-filter', byStatus && byKind && excluded && found && failed && matches(1) &&
      enabled('taskStatus', ['running','success','failed']) && enabled('taskKind', ['demo','upload']))
    send('taskSearch', '找不到的任务')
    check('jobs-empty', matches() && !get('taskHint').hidden && /没有|暂无|未找到|无匹配/.test(get('taskHint').text ?? ''))
    send('taskSearch', '')
    send('taskKind', '')
    send('taskStatus', '')
    check('jobs-reset', enabled('taskStatus', ['']) && enabled('taskKind', ['']) && matches(1,2,3,4,5,6))
  } finally { close() }
}

function checkRun(engine: Engine, page: Page, check: Check, mode: Mode) {
  const {get, send, close} = session(engine, page, mode)
  try {
    send()
    send('demo', '', 'click')
    const trace = new Set(get(probe).text?.split(' '))
    const title = get('statusTitle').text ?? ''
    const done = trace.has('submitted') && trace.has('finished') && !get('statusTitle').hidden &&
      /完成|成功/.test(title) && !/失败|未完成|未成功/.test(title) &&
      ['demo','run'].every(id => !get(id).disabled && !get(id).hidden)
    if (mode === 'normal') return check('jobs-submit', done)
    // 没有真正挂起的请求就不能验证慢响应。旧列表单独挂在提交前，避免两个问题相互遮挡。
    if (!trace.has('pending')) return
    if (mode === 'progress') return check('jobs-progress', done)
    const listed = () => get('taskList').children?.some(node => {
      const label = text(node)
      return label.includes(sample.slice(0,8)) && /已完成|成功/.test(label)
    })
    if (!done || !trace.has('fresh') || !listed()) return
    send(probe, '', 'click')
    if (get(probe).text === 'submitted finished fresh') check('jobs-order', !!listed())
  } finally { close() }
}

export async function jobPageChecks(html: string): Promise<LocalCheck[]> {
  const page = pageFrom(html)
  const results = new Map<CaseId, LocalCheck>()
  const check: Check = (id, ok) => {
    const [label, pass, fail, fix] = cases[id]
    results.set(id, ok ? {id, label, status:'pass', detail:pass} : {id, label, status:'fail', detail:fail, fix})
  }
  const {list, demo} = support(page)
  if (page && (list || demo)) {
    const engine = await getQuickJS()
    if (list) {
      try { checkList(engine, page, check) } catch { /* 无法执行的检查保持未验证。 */ }
    }
    if (demo) {
      for (const mode of ['normal','progress','order'] as const) {
        if (mode !== 'normal' && !list) continue
        try { checkRun(engine, page, check, mode) } catch { /* 不转述候选脚本的异常或输出。 */ }
      }
    }
  }
  return (Object.keys(cases) as CaseId[]).map(id => results.get(id) ?? {
    id, label:cases[id][0], status:'skip', detail:'这页不支持这项模拟操作，或没能复现所需场景。'
  })
}
