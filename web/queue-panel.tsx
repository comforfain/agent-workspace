import {useId} from 'react';
import type {Project} from './api';
import {editable as canEdit, queueCalls, type QueueItem, type QueueState} from './task-queue';
import {stages} from './task-history';
import {projectLocations} from './project-locations';
import {Glyph} from './workspace-art';
import './queue-panel.css';

type Props = {
  queue: QueueState; projects: Project[];
  onMove: (id: string, offset: -1 | 1) => void;
  onRemove: (id: string) => void;
  onClear: () => void; onStart: () => void; onPause: () => void;
  onView: (item: QueueItem) => void; onCheck: () => void;
};

const labels: Record<QueueItem['status'], string> = {
  waiting: '待执行', starting: '正在启动', active: '执行中', uncertain: '待核对',
  complete: '已完成', attention: '需要查看', cancelled: '已停止',
};
const modes = {draft: '准备执行', running: '按顺序执行中', paused: '已暂停后续任务', done: '队列已结束'};
const calls = (items: QueueItem[]) => items.reduce((sum, item) => sum + queueCalls(item), 0);

function QueueDetails({item, position, project}: {item: QueueItem; position: number; project?: string}) {
  const title = item.goal.split(/[｜\r\n]/, 1)[0].trim() || '网页协作';
  const state = item.status === 'active' && item.stage ? stages[item.stage] : labels[item.status];
  return <details className="queue-details">
    <summary>
      <span className="queue-number">{position}</span>
      <span className="queue-brief">
        <strong>{title}</strong>
        <span><span>{project ?? '项目不可用'}</span> · 最多 {queueCalls(item)} 次</span>
      </span>
      <span className="queue-status">{state}</span>
      <Glyph name="down"/>
    </summary>
    <div className="queue-scope">
      <p>{item.goal}</p>
      <dl>
        <dt>所属项目</dt><dd>{project ?? '项目不可用'}</dd>
        <dt>方案 A</dt><dd>{item.modelA}</dd>
        <dt>方案 B</dt><dd>{item.modelB}</dd>
        <dt>只读点评</dt><dd>{item.reviewer}</dd>
        <dt>完整协作</dt><dd>{item.pipeline ? '已选，融合、推荐并按需优化' : '未选'}</dd>
        <dt>自动修复</dt><dd>{item.repair ? '已选，出错时每版最多修复一次' : '未选'}</dd>
      </dl>
    </div>
  </details>;
}

export function QueuePanel({queue, projects, onMove, onRemove, onClear, onStart, onPause, onView, onCheck}: Props) {
  const description = useId();
  const {items, mode, message} = queue;
  const locations = projectLocations(projects);
  const names = new Map(projects.map(({id,name}) => {
    const parent = locations.get(id);
    return [id, parent ? name + ' · ' + parent : name];
  }));
  const waiting = items.filter(item => item.status === 'waiting');
  const missing = waiting.some(item => !names.has(item.projectId));
  const active = items.some(item => item.status === 'active' || item.status === 'starting');
  const uncertain = items.find(item => item.status === 'uncertain');
  const lostProgress = !!uncertain?.stage;
  const editable = !uncertain && canEdit(queue);
  const ready = editable && !active && waiting.length > 0;
  const full = waiting.some(item => item.pipeline);
  const completed = items.filter(item => item.status === 'complete').length;
  if (!items.length) return <section className="queue-empty">
    <span><Glyph name="layers"/></span>
    <strong>还没有排队的任务</strong>
    <p>写下网页需求，点「查看协作计划」，选好模型后点「加入队列」。</p>
    {message && <p role="status">{message}</p>}
  </section>;

  return <section className="queue-panel" aria-label="队列详情">
    <div className="queue-overview" role="status">
      <strong>{uncertain ? lostProgress ? '执行进度待核对' : '启动结果待核对' : modes[mode]}</strong>
      <span>{mode === 'done' ? '已完成 ' + completed + ' / ' + items.length + ' 项' : '共 ' + items.length + ' 项'} · 合计最多调用 {calls(items)} 次</span>
    </div>
    <ol className="queue-items" aria-label="执行顺序">
      {items.map((item, index) => {
        const project = names.get(item.projectId);
        const position = index + 1;
        return <li key={item.id} data-state={item.status}>
          <QueueDetails item={item} position={position} project={project}/>
          {editable && item.status === 'waiting' && <div className="queue-tools">
            <button type="button" className="plain-icon" title="上移" aria-label={'上移第 ' + position + ' 项'}
              disabled={items[index - 1]?.status !== 'waiting'} onClick={() => onMove(item.id, -1)}><Glyph name="down"/></button>
            <button type="button" className="plain-icon" title="下移" aria-label={'下移第 ' + position + ' 项'}
              disabled={items[index + 1]?.status !== 'waiting'} onClick={() => onMove(item.id, 1)}><Glyph name="down"/></button>
            <button type="button" aria-label={'移除第 ' + position + ' 项'} onClick={() => onRemove(item.id)}>移除</button>
          </div>}
          {item.taskId && item !== uncertain && item.status !== 'waiting' && item.status !== 'starting' && <div className="queue-tools">
            <button type="button" disabled={project === undefined} onClick={() => onView(item)}>
              {item.status === 'complete' ? '查看结果' : '查看任务'}<Glyph name="arrow"/>
            </button>
          </div>}
        </li>;
      })}
    </ol>
    <div className="queue-footer">
      {message && <p className="warning" role="status">{message}</p>}
      <div className="queue-hint" id={description}>
        {waiting.length > 0 && <strong>待执行 {waiting.length} 项，最多调用模型 {calls(waiting)} 次</strong>}
        {uncertain ? <p>核对前不会重复启动，也不会执行下一项。</p>
          : mode === 'done' ? <p>清空队列记录后，仍可在各项目中查看任务和结果。</p>
          : mode === 'running' || active ? <p>请保留工作台标签页。刷新或暂停后，当前任务会继续，后续任务需重新确认。可在任务页停止当前任务。</p>
          : ready && <>
            <p>确认后按顺序使用本机账号配额。请保留工作台标签页，刷新或遇到异常会暂停后续任务。收不到回执时只核对，不重复提交。</p>
            <p>模型会收到需求、检查标准、代码改动和操作摘要{full && '。完整协作还会发送预览源码、点评和排版统计'}。每项从启动时的当前分支创建独立 Git 工作区，不自动采纳或合并。</p>
            {missing && <p role="alert">有待执行项目不可用，请检查或移除对应任务。</p>}
          </>}
      </div>
      {uncertain ? <button type="button" className="secondary" onClick={onCheck}>{lostProgress ? '核对执行进度' : '核对启动结果'}</button>
        : mode === 'done' ? <button type="button" className="secondary" onClick={onClear}>清空已结束记录</button>
        : mode === 'running' ? <button type="button" className="secondary" onClick={onPause}>暂停后续任务</button>
        : ready && <button type="button" className="primary" disabled={missing} onClick={onStart} aria-describedby={description}>
          {mode === 'paused' ? '确认继续队列' : '确认并按顺序启动'}
        </button>}
    </div>
  </section>;
}
