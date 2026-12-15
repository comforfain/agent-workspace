import { useEffect, useRef, type ReactNode } from 'react';
import { statusText, type Project, type RunEvent, type Session, type Slot } from './api';
import type { AgentCapabilities, AgentInfo } from '../shared/agents';
import { configuredModel, useDefaultAgent } from './agents';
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
        <p>可在协作任务中切换模型，实际权限以账号为准。</p>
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

function EventTrace({ entries }: {entries: RunEvent[]}) {
  return <details className="history-trace">
    <summary>
      <Glyph name="terminal"/><span>执行记录</span><span>{entries.length} 条</span>
      <Glyph name="down"/>
    </summary>
    <ol>{entries.map(item => <li key={item.id}>
      <div>{item.kind === 'tool' ? '工具记录' : '执行事件'}<EventTime value={item.createdAt}/></div>
      <pre>{item.text}</pre>
    </li>)}</ol>
  </details>;
}

export function Timeline({ events, slot }: {events: RunEvent[]; slot: Slot}) {
  // 只合并同轮相邻事件。以首条记录为键，增量推送不会收起已展开的详情。
  const rows: (RunEvent | RunEvent[])[] = [];
  for (const event of events) {
    if (event.kind === 'tool' || event.kind === 'info') {
      const last = rows.at(-1);
      if (Array.isArray(last) && last[0].runId === event.runId) last.push(event);
      else rows.push([event]);
    } else rows.push(event);
  }
  return <div className="timeline" role="log" aria-label="会话消息">{rows.map(event => {
    if (Array.isArray(event)) return <EventTrace key={event[0].id} entries={event}/>;
    const user = event.kind === 'user';
    const error = event.kind === 'error';
    return <article className="history-message" data-role={event.kind} key={event.id}>
      <header>
        {!user && <span className="history-avatar" aria-hidden="true">{error ? '!' : <Glyph name="terminal"/>}</span>}
        <strong>{user ? '你' : error ? '执行错误' : '助手 ' + slot}</strong><EventTime value={event.createdAt}/>
      </header>
      <MessageBody text={event.text}/>
    </article>;
  })}</div>;
}

export function Inspector({ session, project, slot, events, onClose }: {
  session?: Session; project?: Project; slot: Slot; events: RunEvent[]; onClose: () => void;
}) {
  const status = session?.status || 'idle';
  const agent = useDefaultAgent();
  const path = session?.workspacePath || project?.path;
  const lastUser = events.findLast(event => event.kind === 'user' && event.sessionId === session?.id);
  const current = lastUser ? events.filter(event => event.runId === lastUser.runId) : [];
  const canResume = agent?.capabilities.resume && current.some(event => event.kind === 'assistant');
  return <aside className="inspector conversation-inspector" aria-label="执行检查器">
    <header><Glyph name="panel"/><h2>执行检查器</h2>
      <button type="button" aria-label="收起检查器" title="收起检查器" onClick={onClose}>
        <Glyph name="close"/>
      </button>
    </header>
    <section>
      <div className="inspection-heading"><h3>本轮执行</h3>
        <span role="status" data-state={status}>{statusText[status]}</span>
      </div>
      <dl>
        <div><dt>会话编号</dt><dd>{session?.slot || slot}</dd></div>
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
      <h3>原生会话</h3>
      {session?.nativeSessionId ? <>
        <code>{session.nativeSessionId}</code>
        {canResume && <p>后续追问将沿用此会话。</p>}
      </> : <p>{status === 'running' ? '等待引擎返回会话 ID' : status === 'idle' ? '启动会话后显示 ID' : '未收到原生会话 ID'}</p>}
    </section>
  </aside>;
}

export function AddProjectDialog({ onClose, onAdd }: {onClose: () => void; onAdd: (path: string) => Promise<void>}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} onCancel={onClose} aria-labelledby="add-project-title">
    <form onSubmit={async e => {
      e.preventDefault();
      const path = input.current?.value.trim();
      if (!path || !submit.current || submit.current.disabled) return;
      submit.current.disabled = true;
      try { await onAdd(path); onClose(); } catch (reason) {
        if (feedback.current) feedback.current.textContent = reason instanceof Error ? reason.message : '添加失败';
      } finally { if (submit.current) submit.current.disabled = false; }
    }}>
      <div className="dialog-heading"><h2 id="add-project-title">添加本地项目</h2><button type="button" className="plain-icon" onClick={onClose} aria-label="关闭">×</button></div>
      <label htmlFor="project-path">在文件资源管理器中打开已有项目或新建的空文件夹，复制地址栏里的完整路径。</label>
      <input ref={input} id="project-path" autoFocus required placeholder="例如 D:\项目\任务管理" autoComplete="off"/>
      <p ref={feedback} className="dialog-error" role="alert"/>
      <div className="dialog-actions"><button type="button" className="secondary" onClick={onClose}>取消</button><button ref={submit} className="primary">添加项目</button></div>
    </form>
  </dialog>;
}
