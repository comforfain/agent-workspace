import assert from 'node:assert/strict'
import test from 'node:test'
import {jobPageChecks, jobPageSupport} from '../server/job-page-checks.ts'

// 仅复现界面约定，始终使用 QuickJS 中的模拟请求。测试不依赖用户项目路径。
const buttons = '<button id="demo"></button><button id="run"></button><span id="statusTitle"></span>'
const options = (id: string, ...values: string[]) =>
  '<select id="' + id + '">' + values.map(value => '<option value="' + value + '">' + value + '</option>').join('') + '</select>'
const filters = '<input id="taskSearch">' + options('taskStatus','','running','success','failed') + options('taskKind','','demo','upload') +
  '<span id="taskCount"></span><p id="taskHint"></p><ul id="taskList"></ul>'
const common = 'const el = id => document.getElementById(id);'
const submit = String.raw`
  el('demo').addEventListener('click', async () => {
    el('demo').disabled = el('run').disabled = true;
    el('statusTitle').textContent = '提交中';
    const run = await fetch('/api/run',{method:'POST',body:'{"demo":true}'});
    const response = await run.json();
    void reload();
    const state = await fetch(response.status_url);
    if ((await state.json()).status === 'success') el('statusTitle').textContent = '任务完成';
    el('demo').disabled = el('run').disabled = false;
    void reload();
  });
`
const list = String.raw`
  let jobs = [], newest = 0;
  function display() {
    const keyword = el('taskSearch').value.trim().toLowerCase();
    const status = el('taskStatus').value;
    const kind = el('taskKind').value;
    const rows = jobs.filter(job => (!kind || job.kind === kind) && (!status || job.status === status)
      && (job.id + job.message).toLowerCase().includes(keyword));
    el('taskCount').textContent = rows.length + '/' + jobs.length;
    el('taskHint').textContent = rows.length > 0 ? '' : '没有找到任务';
    el('taskList').replaceChildren(...rows.map(job => {
      const item = document.createElement('li');
      item.textContent = job.id + (job.status === 'success' ? '已完成' : '其他');
      return item;
    }));
  }
  async function reload() {
    const request = ++newest;
    const response = await fetch('/api/jobs');
    const data = await response.json();
    if (request !== newest) return;
    jobs = data.jobs;
    display();
  }
  for (const id of ['taskSearch','taskKind','taskStatus']) el(id).addEventListener('input',display);
  reload();
`
const html = (code: string, fields = buttons + filters) => fields + '<script>' + common + code + '</script>'
const complete = html(list + submit)

test('组合筛选和模拟运行检查只返回固定的中文结论', async () => {
  assert.deepEqual(jobPageSupport(complete), {list:true, demo:true})
  const results = await jobPageChecks(complete)
  assert.equal(results.length, 8)
  assert.equal(new Set(results.map(i => i.id)).size, 8)
  assert.ok(results.every(item => item.status === 'pass' && !item.fix), JSON.stringify(results))
})

test('列表等待和旧结果晚到分别报错，只修一处不能当作全通过', async () => {
  const stale = list.replace('if (request !== newest) return;', '')
  const blocked = submit.replace('void reload();', 'await reload();')
  const errors = async (script: string) => (await jobPageChecks(html(script))).filter(r => r.status === 'fail').map(r => r.id)
  assert.deepEqual(await errors(stale + blocked), ['jobs-progress', 'jobs-order'])
  assert.deepEqual(await errors(stale + submit), ['jobs-order'])
  assert.deepEqual(await errors(list + blocked), ['jobs-progress'])
})

test('按编号能查到但按信息找不到、筛选类型失效、无结果提示消失、按钮未恢复分别识别', async () => {
  const broken = complete.replace('job.id + job.message', 'job.id').replace('job.kind === kind', 'true')
    .replace('没有找到任务', 'PRIVATE_SCRIPT_VALUE')
    .replace("el('demo').disabled = el('run').disabled = false", "el('demo').disabled = true")
  const results = await jobPageChecks(broken)
  for (const id of ['jobs-search','jobs-filter','jobs-empty','jobs-submit']) {
    const check = results.find(item => item.id === id)
    assert.equal(check?.status, 'fail', id)
    assert.ok(check?.fix)
  }
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE_SCRIPT_VALUE/)
})

test('旧页面仍能试演示，没有列表交互或没有制造出慢请求时如实标成没测到', async () => {
  const old = html(submit.replaceAll('void reload();',''), buttons)
  assert.deepEqual(jobPageSupport(old), {list:false, demo:true})
  const previous = await jobPageChecks(old)
  assert.equal(previous.find(item => item.id === 'jobs-submit')?.status, 'pass')
  assert.ok(previous.filter(item => item.id !== 'jobs-submit').every(item => item.status === 'skip'))
  const noSlow = await jobPageChecks(complete.replace('void reload();', ''))
  assert.equal(noSlow.find(item => item.id === 'jobs-progress')?.status, 'skip')
  const missing = complete.replace('<button id="demo"></button>', '')
  assert.equal(jobPageSupport(missing).demo, false)
  assert.equal((await jobPageChecks(missing)).find(item => item.id === 'jobs-submit')?.status, 'skip')
})

test('下拉框缺少选项或按钮被隐藏时，不会因模拟脚本可以直接赋值而误判通过', async () => {
  const page = complete.replace('value="upload"', 'disabled value="upload"').replace('id="demo"', 'hidden id="demo"')
  const result = await jobPageChecks(page)
  assert.equal(result.find(item => item.id === 'jobs-filter')?.status, 'fail')
  assert.equal(result.find(item => item.id === 'jobs-submit')?.status, 'fail')
})

test('不执行外部脚本，页面不兼容、重复控件或脚本异常都不能冒充已通过', async () => {
  for (const page of ['<h1>你好</h1>', complete.replace('<script>', '<script src="external.js">'),
    complete + '<input id="taskSearch">', html("throw Error('PRIVATE_SCRIPT_VALUE')"),
    html('const x = process.env;'), html('const x = require("node:fs");'), complete + 'a'.repeat(1024 * 1024)]) {
    const results = await jobPageChecks(page)
    assert.ok(results.every(item => item.status === 'skip'))
    assert.doesNotMatch(JSON.stringify(results), /PRIVATE_SCRIPT_VALUE/)
  }
})
