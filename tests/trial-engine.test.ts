import assert from 'node:assert/strict'
import test from 'node:test'
import { getQuickJS } from 'quickjs-emscripten'
import { trialEngine, type TrialAction, type TrialSeed } from '../shared/trial-engine.ts'

const engine = await getQuickJS()
const seeds: TrialSeed[] = ['search', 'status', 'kind', 'rows', 'reset', 'message'].map(id => ({
  id, tag: id === 'rows' ? 'ul' : 'input', value: '', text: '', className: '',
  hidden: false, checked: false, disabled: false,
}))
function input(id: string, value: string): TrialAction {
  return {type:'input', id, value, checked:false}
}

test('隔离脚本使用异步示例记录，按搜索词、状态和类型组合筛选并增量刷新', () => {
  const run = trialEngine(engine, `
    const find = id => document.getElementById(id)
    const list = document.querySelector('#rows')
    const matches = (job, field) => !find(field).value || job[field] === find(field).value
    fetch('/api/jobs').then(r => r.json()).then(({jobs}) => {
      function render() {
        list.replaceChildren()
        for (const job of jobs) {
          if (!matches(job,'status') || !matches(job,'kind') || !job.id.includes(find('search').value)) continue
          const li = document.createElement('li')
          const span = document.createElement('span')
          span.className = job.kind
          span.dataset.state = job.status
          span.textContent = job.id
          li.append(span)
          list.appendChild(li)
        }
      }
      for (const id of ['search','status','kind']) find(id).addEventListener('input', render)
      render()
    })
  `, seeds, true)
  try {
    const rows = (action: TrialAction | null) => {
      const [patch] = run(action)
      assert.equal(patch.id, 'rows')
      return patch.children!.map(node => node.children[0])
    }
    assert.equal(rows(null).length, 6)
    assert.equal(rows(input('status', 'success')).length, 2)
    assert.deepEqual(rows(input('kind', 'upload')), [
      {tag:'span', text:'demo-004', className:'upload', state:'success', children:[]},
    ])
    assert.deepEqual(rows(input('search', 'demo-003')), [])
    assert.equal(rows(input('search', '004'))[0].text, 'demo-004')
    assert.deepEqual(run(input('search', '004')), [])
  } finally { run.dispose() }
})

test('后端记录仅作为数据回放，空列表不回退到示例，页面不能调用真实接口', () => {
  const job = {id:'f'.repeat(32), kind:'demo', status:'success', created_at:'2026-01-01T10:00:00Z',
    message:'</script>"意外的输入"'} as const
  for (const jobs of [[job], []]) {
    const run = trialEngine(engine, `
      const msg = document.getElementById('message')
      Promise.all([
        fetch('/api/jobs').then(r => r.json()),
        fetch('/api/run',{method:'POST'}).then(() => 'ran', () => 'blocked')
      ]).then(([{jobs}, action]) => {
        const input = document.getElementById('search')
        const render = () => msg.textContent = jobs.filter(job => job.id.includes(input.value))
          .map(job => job.message).join(',') + '|' + action
        input.addEventListener('input', render)
        render()
      })
    `, seeds, jobs)
    try {
      assert.deepEqual(run(null), [{id:'message', text:(jobs.length ? job.message : '') + '|blocked'}])
      if (jobs.length) assert.deepEqual(run(input('search','demo-004')), [{id:'message', text:'|blocked'}])
    } finally { run.dispose() }
  }
})

test('仅传入 JSON 字符串，修改文本、开关及样式时不覆盖无关字段', () => {
  const run = trialEngine(engine, `
    const search = document.querySelector('#search')
    const msg = document.getElementById('message')
    search.addEventListener('change', event => {
      msg.textContent = event.target.value
      msg.classList.toggle('chosen', event.target.checked)
      msg.hidden = true
    })
    document.getElementById('reset').addEventListener('click', () => {
      search.value = ''
      search.checked = false
    })
  `, seeds, false)
  try {
    assert.deepEqual(run(null), [])
    const text = '<script>throw Error()</script>"'
    assert.deepEqual(run({...input('search', text), type:'change', checked:true}), [
      {id:'message', text, className:'chosen', hidden:true},
    ])
    assert.deepEqual(run({...input('reset', ''), type:'click'}), [{id:'search', value:'', checked:false}])
  } finally { run.dispose() }
})

test('没有宿主桥接，按显式授权只开放两项示例读取，不支持上传或真实请求', () => {
  for (const enabled of [false, true]) {
    const run = trialEngine(engine, `
      if ([typeof process, typeof require, typeof XMLHttpRequest, typeof WebSocket, typeof postMessage]
          .some(value => value !== 'undefined')) throw Error()
      const read = (url, opts) => fetch(url, opts).then(r => r.json()).then(
        value => (value.jobs || value.archives).length, () => 'blocked')
      Promise.all([
        read('/api/jobs'), read('/api/archives'), read('/api/jobs', {method:'POST'}),
        read('/api/run', {method:'POST'}), read('https://example.invalid/api/jobs')
      ]).then(result => document.getElementById('message').textContent = result.join(','))
    `, seeds, enabled)
    try {
      const prefix = enabled ? '6,0' : 'blocked,blocked'
      assert.deepEqual(run(null), [{id:'message', text:prefix + ',blocked,blocked,blocked'}])
    } finally { run.dispose() }
  }
})

test('脚本异常、动态标签越界、过量输出及无穷微任务均停止试用并隐藏原始错误', () => {
  const expected = {message:'页面脚本无法在隔离环境中完成交互，试用已停止。'}
  for (const script of [
    'throw Error("内部信息")',
    'Promise.resolve().then(() => { throw Error("异步异常") })',
    'new Promise(() => {})',
    '"x".repeat(24000000)',
    'document.getElementById("rows").append(document.createElement("iframe"))',
    'document.getElementById("message").textContent = "超".repeat(50000)',
    'const again = () => Promise.resolve().then(again); again()',
  ]) {
    const run = trialEngine(engine, script, seeds, false)
    assert.throws(() => run(null), expected)
    assert.throws(() => run(input('kind','')), expected)
  }
})

test('同步死循环受单步时间预算约束', {timeout:5000}, () => {
  const run = trialEngine(engine, `
    document.getElementById('search').addEventListener('input', () => { while (true) {} })
  `, seeds, false)
  assert.deepEqual(run(null), [])
  assert.throws(() => run(input('search', 'test')), /试用已停止/)
})
