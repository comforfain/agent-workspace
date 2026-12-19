import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { statusText, type Project, type RunEvent, type Session, type Slot } from './api';
import type { AgentCapabilities, AgentInfo } from '../shared/agents';
import { configuredModel, useDefaultAgent } from './agents';
import type { ChatSource } from './chat-task';
import { completedDiscussions, discussionSource, readDiscussionTask, type DiscussionRound } from './discussion-task';
import './conversation-history.css';
import './runtime.css';

import { Glyph } from './workspace-art';

const capabilities: Record<keyof AgentCapabilities, string> = {
  readOnly: '只读', write: '写入', resume: '续接会话', streaming: '实时输出',
  cancellation: '停止执行', usage: '用量统计', interactiveApproval: '交互审批', imageInput: '图片输入',
};

export function RuntimeLine({runtime}: {runtime: AgentInfo}) {
  const {installed, version, detail, models, capabilities: {readOnly, write}} = runtime;
  const state = !installed ? 'missing' : readOnly || write ? 'active' : 'probe';
  const access = !write ? '只读' : readOnly ? '支持读写' : '支持写入';
  return <details className="runtime-entry" data-state={state}>
    <summary className="runtime-line">
      <span className="runtime-symbol" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
          strokeLinecap="round" strokeLinejoin="round">
          {runtime.id === 'antigravity'
            ? <path d="M12 2C11 8.5 8.5 11 2 12c6.5 1 9 3.5 10 10 1-6.5 3.5-9 10-10-6.5-1-9-3.5-10-10Z"/>
            : <><rect x="2" y="4" width="20" height="16" rx="3.5"/><path d="m6 9 3 3-3 3m6 0h5"/></>}
        </svg>
      </span>
      <strong>{runtime.name}</strong>
      <span className="runtime-state">{state === 'missing' ? '未检测到' : state === 'probe' ? '仅检测' : access}</span>
      <svg className="runtime-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>
      {state === 'active' && <small className="runtime-model">
        {runtime.defaultModel && '默认 '}{configuredModel(runtime)}
      </small>}
    </summary>
    <div className="runtime-info">
      {installed && version && <p className="runtime-version">CLI 版本 <code>{version}</code></p>}
      {detail && detail !== '已检测到 CLI' && <p>{detail}</p>}
      {!installed && !detail && <p>本机未找到此引擎。</p>}
      {state === 'probe' && <p>仅检测安装版本，不参与会话或任务。</p>}
      {installed && write && (models.length ? <div className="runtime-catalog">
        <h3>本机模型目录 · {models.length}</h3>
        <ul>{models.map(option => <li key={option.model}><code>{option.model}</code></li>)}</ul>
        <p>在聊天输入框下方或协作任务中选择模型，实际权限以账号为准。</p>
      </div> : <p>未读到模型目录，将使用工作台配置。</p>)}
      {state === 'active' && <dl aria-label="引擎能力">
        {(Object.keys(capabilities) as (keyof AgentCapabilities)[]).map(key =>
          <div key={key}><dt>{capabilities[key]}</dt><dd>{runtime.capabilities[key] ? '支持' : '不支持'}</dd></div>)}
      </dl>}
    </div>
  </details>;
}

const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const fullTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hour12: false });
function EventTime({ value }: {value: string}) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return <time dateTime={parsed.toISOString()} title={fullTimeFormat.format(parsed)}>{clockFormat.format(parsed)}</time>;
}

function MessageBody({ text }: {text: string}) {
  const blocks: ReactNode[] = [];
  let buffer: string[] = [];
  let fence = '';
  let language = '';
  function flush() {
    if (!buffer.length) return;
    const content = buffer.join('\n');
    blocks.push(fence ? <div key={blocks.length} className="history-code">
      {language && <span>{language}</span>}
      <pre tabIndex={0} aria-label="代码"><code>{content}</code></pre>
    </div> : <p key={blocks.length}>{content}</p>);
    buffer = [];
  }
  // 仅识别代码围栏。消息、语言标签和命令始终作为文本，避免执行历史里的 HTML。
  for (const line of text.split(/\r\n?|\n/)) {
    const marker = /^\s*(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (marker && !fence && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      flush();
      fence = marker[1];
      language = marker[2].trim();
    } else if (marker && fence && marker[1].startsWith(fence) && !marker[2].trim()) {
      flush();
      fence = '';
    } else buffer.push(line);
  }
  flush();
  return <div className="message-copy">{blocks}</div>;
}

// 讨论轮和发言人只看工作台记录的标识，不能用回复里的文字判断分工或进度。
function isDiscussion(event?: RunEvent) {
  return event?.runId.startsWith('discussion:') === true;
}

function discussionSlot(event: RunEvent) {
  return isDiscussion(event) ? event.slot : undefined;
}

function activeSpeaker(latest?: RunEvent) {
  if (latest && latest.kind !== 'error') return discussionSlot(latest);
}

function messageTitle(event: RunEvent, slot: Slot) {
  if (event.kind === 'user') return '你';
  const speaker = discussionSlot(event);
  if (event.kind === 'error') return speaker ? '助手 ' + speaker + ' · 执行错误' : '执行错误';
  if (!isDiscussion(event)) return '助手 ' + slot;
  return speaker ? '助手 ' + speaker : '助手';
}

const discussionRole = {A: '分析', B: '补充'};

function EventTrace({ entries }: {entries: RunEvent[]}) {
  const speaker = discussionSlot(entries[0]);
  return <details className="history-trace">
    <summary>
      <Glyph name="terminal"/><span>{speaker && speaker + ' 的'}执行记录</span><span>{entries.length} 条</span>
      <Glyph name="down"/>
    </summary>
    <ol>{entries.map(item => <li key={item.id}>
      <div>{item.kind === 'tool' ? '工具记录' : '执行事件'}<EventTime value={item.createdAt}/></div>
      <pre>{item.text}</pre>
    </li>)}</ol>
  </details>;
}

type DiscussionActions = {
  project: Project; session: Session; disabled: boolean;
  prepare: (source: ChatSource) => void; open: (taskId: string) => void;
};

function DiscussionAction({round, actions}: {round: DiscussionRound; actions: DiscussionActions}) {
  const {project, session, disabled, prepare, open} = actions;
  const [task] = useState(() => readDiscussionTask(project.id, round));
  function handle() {
    if (task) return open(task);
    const source = discussionSource(project, session, round);
    if (source) prepare(source);
  }
  return <div className="discussion-action">
    <div>
      <strong>{task ? '这轮讨论已经建好任务' : '想按这次讨论改项目？'}</strong>
      <p>{task ? '可以接着查看进度和结果。' : '挑选两人的建议，写进需求或检查要求。整理时不用 AI 额度。'}</p>
    </div>
    <button type="button" className="secondary" onClick={handle} disabled={disabled}>
      <Glyph name={task ? 'arrow' : 'new'}/>{task ? '查看已建任务' : '整理成任务'}
    </button>
  </div>;
}

export function Timeline({events, slot, running, discussion}: {
  events: RunEvent[]; slot: Slot; running?: boolean; discussion?: DiscussionActions;
}) {
  const active = running && activeSpeaker(events.at(-1));
  const rounds = discussion && !discussion.session.workspacePath && discussion.project.id === discussion.session.projectId
    ? completedDiscussions(events, discussion.session.id) : undefined;
  // 只合并同轮同一助手的相邻事件。以首条记录为键，增量推送不会收起已展开的详情。
  const rows: (RunEvent | RunEvent[])[] = [];
  for (const event of events) {
    if (event.kind === 'tool' || event.kind === 'info') {
      const last = rows.at(-1);
      if (Array.isArray(last) && last[0].runId === event.runId && discussionSlot(last[0]) === discussionSlot(event)) last.push(event);
      else rows.push([event]);
    } else rows.push(event);
  }
  return <div className="timeline" role="log" aria-label="会话消息">{rows.map(event => {
    if (Array.isArray(event)) {
      const round = rounds?.get(event[event.length-1].id);
      return <Fragment key={event[0].id}>
        <EventTrace entries={event}/>
        {round && discussion && <DiscussionAction round={round} actions={discussion}/>}
      </Fragment>;
    }
    const user = event.kind === 'user';
    const error = event.kind === 'error';
    const speaker = discussionSlot(event);
    return <article className="history-message" data-role={event.kind} data-speaker={speaker} key={event.id}>
      <header>
        {!user && <span className="history-avatar" aria-hidden="true">{error ? '!' : <Glyph name="terminal"/>}</span>}
        {user && isDiscussion(event) && <span className="discussion-role">双人讨论</span>}
        <strong>{messageTitle(event, slot)}</strong>
        {event.kind === 'assistant' && speaker && <span className="discussion-role">{discussionRole[speaker]}</span>}
        <EventTime value={event.createdAt}/>
      </header>
      <MessageBody text={event.text}/>
    </article>;
  })}
    {active && <div className="discussion-progress" role="status">
      {active === 'A' ? '助手 A 正在分析，接下来由 B 补充' : '助手 B 正在核对 A 的回答并补充建议'}
    </div>}
  </div>;
}

export function Inspector({ session, project, slot, events, onClose }: {
  session?: Session; project?: Project; slot: Slot; events: RunEvent[]; onClose: () => void;
}) {
  const status = session?.status || 'idle';
  const agent = useDefaultAgent();
  const path = session?.workspacePath || project?.path;
  const lastUser = events.findLast(event => event.kind === 'user' && event.sessionId === session?.id);
  const current = lastUser ? events.filter(event => event.runId === lastUser.runId && event.sessionId === lastUser.sessionId) : [];
  const discussion = isDiscussion(lastUser);
  const owner = session?.slot || slot;
  const active = status === 'running' && activeSpeaker(current.at(-1));
  const replied = (member: Slot) => current.some(event => event.kind === 'assistant' && event.slot === member);
  const canResume = agent?.capabilities.resume && (discussion ? replied(owner) : current.some(event => event.kind === 'assistant'));
  function memberStatus(member: Slot) {
    if (active === member) return '进行中';
    if (replied(member)) return '已回复';
    if (active === 'A' && member === 'B') return '等待 A';
    return '未回复';
  }
  return <aside className="inspector conversation-inspector" aria-label="执行检查器">
    <header><Glyph name="panel"/><h2>执行检查器</h2>
      <button type="button" aria-label="收起检查器" title="收起检查器" onClick={onClose}>
        <Glyph name="close"/>
      </button>
    </header>
    <section>
      <div className="inspection-heading"><h3>{discussion ? '双人讨论' : '本轮执行'}</h3>
        <span role="status" data-state={status}>{statusText[status]}</span>
      </div>
      <dl>
        {discussion ? (['A','B'] as const).map(member => <div key={member}>
          <dt>{member} · {discussionRole[member]}</dt>
          <dd>{memberStatus(member)}</dd>
        </div>) : <div><dt>会话编号</dt><dd>{owner}</dd></div>}
        {lastUser && <>
          <div><dt>开始时间</dt><dd><EventTime value={lastUser.createdAt}/></dd></div>
          <div><dt>工具记录</dt><dd>{current.filter(event => event.kind === 'tool').length} 条</dd></div>
        </>}
      </dl>
    </section>
    <section>
      <h3>当前配置</h3>
      <dl>
        <div><dt>默认引擎</dt><dd>{agent?.name ?? '未找到'}</dd></div>
        <div><dt>默认模型</dt><dd><code>{agent ? configuredModel(agent) : '暂无配置'}</code></dd></div>
        <div><dt>工作区权限</dt><dd className="inspection-access"><Glyph name="lock"/>只读</dd></div>
      </dl>
    </section>
    <section>
      <h3>工作目录</h3>
      {path ? <div className="inspection-path"><Glyph name="folder"/><code>{path}</code></div> : <p>尚未选择项目</p>}
    </section>
    <section>
      <h3>{discussion && '助手 ' + owner + ' 的'}原生会话</h3>
      {session?.nativeSessionId ? <>
        <code>{session.nativeSessionId}</code>
        {canResume && <p>{discussion ? '只有助手 ' + owner + ' 会接着这段对话回答。' : '后续追问将沿用此会话。'}</p>}
      </> : <p>{status === 'running' ? '等待引擎返回会话 ID' : status === 'idle' ? '启动会话后显示 ID' : '未收到原生会话 ID'}</p>}
    </section>
  </aside>;
}
