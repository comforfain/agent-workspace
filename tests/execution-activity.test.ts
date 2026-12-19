import assert from 'node:assert/strict'
import {test} from 'node:test'
import type {CandidateExecution} from '../server/competition-store.ts'
import {commandActivity, recentActivity} from '../shared/execution-activity.ts'
import {executionActivity,executionTrail} from '../web/execution-activity.ts'

const active:CandidateExecution = {
  id:'run', slot:'A', model:null, reasoningEffort:null, nativeSessionId:null, status:'running',
  startedAt:'2026-12-15T01:00:00Z', finishedAt:null, error:null, files:[], usage:null,
  summary:'我会运行测试。已经通过。private-token',
  commands:[{command:'private-command',exitCode:0},{command:'node --test token=[redacted]',exitCode:1}],
}

test('只把单条已知命令概括成固定动作，不显示命令、参数或路径',()=>{
  const cases = [
    ['node --test token=[redacted]', '运行测试'],
    ['npm.cmd run test -- --secret=private', '运行测试'],
    ['python -m pytest tests/private.py', '运行测试'],
    ['npm run build', '构建项目'],
    ['npx tsc --noEmit', '检查代码'],
    ['git diff -- private.txt', '查看文件改动'],
    ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Get-Content C:\\private.txt"', '阅读文件'],
    ["/bin/bash -lc 'rg --files web'", '查看文件列表'],
    ["pwsh -Command 'Select-String -Path private.txt -Pattern token'", '搜索内容'],
  ]
  for (const [command,action] of cases) assert.equal(commandActivity(command),action)
})

test('不能把计划、输出里的命令文字、复合操作和截断的命令当成明确进展',()=>{
  for (const command of ['','private-command','echo npm run build','npm run build:other','node --test-other',
    'powershell -Command "Write-Output npm test"','pwsh -Command "Get-Content private.txt; npm test"',
    'npm test --help','rg --version','pwsh -Command "pytest -h"',
    'git status && npm test','rg foo | other','npm test\nsecret','node --test '.padEnd(1500,'x')]) {
    assert.equal(commandActivity(command),undefined)
  }
  for (const action of [undefined,'npm test','运行测试已通过','private/path','运行测试\nprivate-token']) {
    assert.equal(recentActivity(action,3),undefined)
  }
  for (const count of [0,-1,1.2,Infinity,Number.MAX_SAFE_INTEGER+1]) assert.equal(recentActivity('运行测试',count),undefined)
})

test('A、B、融合 C 仅显示最近一次已记录的尝试，退出码不能证明通过或完成',()=>{
  for (const slot of ['A','B','C']) {
    for (const exitCode of [0,1]) {
      const commands = [active.commands[0],{...active.commands[1],exitCode}]
      assert.equal(executionActivity({...active,slot,commands}),'最近尝试运行测试 · 已记录 2 次操作')
    }
  }
  assert.equal(executionActivity({...active,commands:Array(64).fill(active.commands[1])}),
    '最近尝试运行测试 · 已记录至少 64 次操作')
  assert.equal(executionActivity({...active,commands:active.commands.toReversed()}),undefined)
})

test('无有效完成记录、已结束或已进入复核的版本不声称仍有进展',()=>{
  for (const status of ['verifying','cancelling','failed','cancelled','interrupted','succeeded'] as const) {
    assert.equal(executionActivity({...active,status}),undefined)
  }
  assert.equal(executionActivity({...active,finishedAt:active.startedAt}),undefined)
  assert.equal(executionActivity({...active,recoveredFrom:'old'}),undefined)
  for (const commands of [[],[{command:'npm test',exitCode:NaN}],[{command:' ',exitCode:0},active.commands[1]],
    Array(2),Array(65).fill(active.commands[1])]) {
    assert.equal(executionActivity({...active,commands}),undefined)
  }
})

test('A、B、C 的最近操作只保留末尾三段，连续同类合并，按实际发生顺序显示',()=>{
  const commands = ['rg --files private','cat private.js','head private.js','git diff -- secret.txt',
    'git status','npm test','node --test private.test.ts'].map((command,index)=>({command,exitCode:index%2}))
  for (const slot of ['A','B','C']) {
    for (const status of ['running','succeeded','failed','cancelled','interrupted'] as const) {
      const finishedAt = status === 'running' ? null : '2026-12-15T01:02:00Z'
      assert.deepEqual(executionTrail({...active,slot,commands,status,finishedAt}),['阅读文件','查看文件改动','运行测试'])
    }
  }
  assert.deepEqual(executionTrail({...active,commands:Array(64).fill(active.commands[1])}),['运行测试'])
  assert.deepEqual(executionTrail({...active,commands:commands.map(item=>({...item,exitCode:1}))}),
    ['阅读文件','查看文件改动','运行测试'])
})

test('未知操作保留位置，不显示命令、参数、路径或助手结论，没有可辨认的动作就不展示',()=>{
  const unknown = [active.commands[0],{command:'npm test && echo secret',exitCode:0},
    {command:'rg --version',exitCode:0},{command:'node --test '.padEnd(1500,'x'),exitCode:0}]
  const run = active.commands[1]
  assert.deepEqual(executionTrail({...active,commands:unknown}),[])
  assert.deepEqual(executionTrail({...active,commands:[run,...unknown,run]}),['运行测试','其他操作','运行测试'])
  assert.deepEqual(executionTrail({...active,commands:[...unknown,run,...unknown]}),['其他操作','运行测试','其他操作'])
})

test('本机复核不重复展示旧操作，任一命令记录不完整时整段隐藏',()=>{
  assert.deepEqual(executionTrail({...active,recoveredFrom:'old'}),[])
  const recent = ['git status','pytest','vite build'].map(command=>({command,exitCode:0}))
  for (const commands of [[],Array(2),Array(65).fill(active.commands[1]),
    [{command:' ',exitCode:0},...recent],[{command:'npm test',exitCode:0.5},...recent],
    [{command:'cat secret.txt',exitCode:NaN},...recent]]) {
    assert.deepEqual(executionTrail({...active,commands}),[])
  }
})
