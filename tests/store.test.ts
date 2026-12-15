import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store, StoreError } from '../server/store.ts';

test('项目按路径幂等，新会话以独立的空历史开始', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.addProject(process.cwd());
  assert.deepEqual(store.addProject(path.join(process.cwd(), '.')), project);
  assert.equal(store.listProjects().length, 1);
  assert.equal(store.getProject('missing'), undefined);
  assert.throws(() => store.createSession('missing', 'A', 'A'), { statusCode: 404 });
  const session = store.createSession(project.id, 'A', '  审查  ');
  assert.equal(session.status, 'idle');
  assert.equal(session.title, '审查');
  assert.equal(session.nativeSessionId, null);
  assert.deepEqual(store.listEvents(session.id), []);
});

test('同一会话只接受一次启动，终态和原生会话绑定抵御旧回调', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const session = store.createSession(store.addProject(process.cwd()).id, 'A', 'A');
  assert.throws(() => store.startRun(session.id, ' '), { statusCode: 400 });
  const first = store.startRun(session.id, '读取文件');
  assert.throws(() => store.startRun(session.id, '重复启动'), { statusCode: 409 });
  assert.equal(store.listEvents(session.id).length, 1);
  store.setNativeSessionId(session.id, first.runId, 'thread-a');
  store.appendEvent(session.id, first.runId, 'assistant', '已读取');
  assert.equal(store.finishRun(session.id, first.runId, 'succeeded', '完成')?.kind, 'info');
  const second = store.startRun(session.id, '继续');
  assert.equal(store.finishRun(session.id, first.runId, 'cancelled', '迟到的回调'), undefined);
  assert.throws(() => store.appendEvent(session.id, first.runId, 'assistant', '旧输出'), StoreError);
  assert.throws(() => store.setNativeSessionId(session.id, first.runId, 'thread-b'), StoreError);
  assert.throws(() => store.setNativeSessionId(session.id, second.runId, 'thread-b'), StoreError);
  store.setNativeSessionId(session.id, second.runId, 'thread-a');
  assert.equal(store.getSession(session.id)?.status, 'running');
  store.finishRun(session.id, second.runId, 'cancelled', '已取消');
  assert.equal(store.getSession(session.id)?.status, 'cancelled');
  const events = store.listEvents(session.id);
  assert.deepEqual(events.map(event => event.text), ['读取文件', '已读取', '完成', '继续', '已取消']);
  assert.deepEqual(events.map(event => event.id), [...events.map(event => event.id)].sort((a, b) => a - b));
});

test('并行会话分别存储产物和身份，不能借用其他会话执行', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.addProject(process.cwd());
  const a = store.createSession(project.id, 'A', 'A');
  const b = store.createSession(project.id, 'B', 'B');
  const first = store.startRun(a.id, 'A 的消息');
  const second = store.startRun(b.id, 'B 的消息');
  store.setNativeSessionId(a.id, first.runId, 'thread-a');
  assert.throws(() => store.setNativeSessionId(b.id, second.runId, 'thread-a'), { statusCode: 409 });
  assert.throws(() => store.appendEvent(a.id, second.runId, 'tool', '错误的消息'), { statusCode: 409 });
  assert.equal(store.finishRun(a.id, second.runId, 'failed', '错误'), undefined);
  store.setNativeSessionId(b.id, second.runId, 'thread-b');
  store.finishRun(b.id, second.runId, 'failed', '进程失败');
  assert.equal(store.getSession(a.id)?.status, 'running');
  assert.deepEqual(store.listEvents(a.id).map(event => event.text), ['A 的消息']);
  assert.deepEqual(store.listEvents(b.id).map(event => event.kind), ['user', 'error']);
});

test('服务重启保留消息和原生 ID，每个未完成执行只恢复一次', (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'agent-workspace-store-'));
  const filename = path.join(folder, 'data', 'workspace.db');
  let store = new Store(filename);
  t.after(() => {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const project = store.addProject(process.cwd());
  const session = store.createSession(project.id, 'B', 'B');
  const first = store.startRun(session.id, '开始');
  store.setNativeSessionId(session.id, first.runId, 'thread-b');
  store.appendEvent(session.id, first.runId, 'tool', '已读文件');
  store.close();
  store = new Store(filename);
  assert.equal(store.getSession(session.id)?.status, 'interrupted');
  assert.equal(store.getSession(session.id)?.nativeSessionId, 'thread-b');
  const recovered = store.listEvents(session.id);
  assert.deepEqual(recovered.map(event => event.kind), ['user', 'tool', 'error']);
  store.close();
  store = new Store(filename);
  assert.deepEqual(store.listEvents(session.id), recovered);
  const retry = store.startRun(session.id, '继续');
  assert.notEqual(retry.runId, first.runId);
  assert.equal(store.getSession(session.id)?.status, 'running');
});
