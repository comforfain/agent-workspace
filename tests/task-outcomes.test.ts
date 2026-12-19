import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../server/store.ts'
import { taskOutcomesFor } from '../server/task-outcomes.ts'
import { historyState } from '../web/task-history.ts'

test('项目文件夹找不到时保留任务，避免把未核对的旧结果标为已采用或等你决定', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const project = store.addProject(join(tmpdir(), randomUUID()))
  const read = taskOutcomesFor({ store, dataDir: tmpdir(), desktopRoot: tmpdir(),
    getPair: () => null, isAutomating: () => false })
  const tasks = ['单人', '双人'].map(name =>
    store.tasks.create(project.id, name, '修改页面', '保留功能', 'a'.repeat(40), 'main'))
  assert.equal((await read(project, [])).size, 0)
  const outcomes = await read(project, tasks.map(task => ({...task, status: 'ready'})))
  assert.equal(outcomes.size, 2)
  for (const task of tasks) {
    const outcome = outcomes.get(task.id)
    assert.equal(outcome, 'unavailable')
    assert.deepEqual(historyState({...task, status: 'ready', pairStage: 'passed', outcome}),
      ['attention', '暂时无法核对记录'])
  }
  assert.equal(store.tasks.list(project.id).length, 2)
})
