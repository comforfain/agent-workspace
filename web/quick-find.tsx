import {useEffect, useId, useMemo, useRef, useState} from 'react';
import type {Project, Session, Workspace} from './api';
import {Glyph} from './workspace-art';
import './quick-find.css';

type Result = {kind: 'project'; item: Project} | {kind: 'session'; item: Session; project: Project};

function normalized(text: string) {
  return text.trim().toLowerCase().replaceAll('\\', '/');
}

// 只查已加载的项目和会话标题。会话必须能定位到所属项目才可打开。
export function findWorkspaceItems(workspace: Workspace, query: string): Result[] {
  const term = normalized(query);
  const projects = new Map(workspace.projects.map(item => [item.id, item]));
  const results: Result[] = [];
  for (const item of workspace.projects) {
    if (normalized(item.name).includes(term) || normalized(item.path).includes(term)) {
      results.push({kind: 'project', item});
    }
  }
  const sessions = workspace.sessions.filter(item => normalized(item.title || '未命名会话').includes(term))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const item of sessions) {
    const project = projects.get(item.projectId);
    if (project) results.push({kind: 'session', item, project});
  }
  return results;
}

function resultKey(result: Result) {
  return result.kind + '-' + result.item.id;
}

export function QuickFind({workspace, onClose, onProject, onSession}: {
  workspace: Workspace; onClose: () => void; onProject: (item: Project) => void; onSession: (item: Session) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = useRef<HTMLLIElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState('');
  const results = useMemo(() => findWorkspaceItems(workspace, query), [workspace, query]);
  const index = Math.max(0, results.findIndex(item => resultKey(item) === activeKey));
  const current = results[index];

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    selected.current?.scrollIntoView({block: 'nearest'});
  }, [index, query]);

  function dismiss() {
    dialog.current?.close();
    onClose();
  }
  function choose(result: Result) {
    dismiss();
    if (result.kind === 'project') onProject(result.item);
    else onSession(result.item);
  }

  return <dialog ref={dialog} className="quick-find" aria-label="快速查找" onCancel={e => {
    e.preventDefault();
    dismiss();
  }} onClick={e => { if (e.target === e.currentTarget) dismiss(); }}>
    <div className="quick-find-input">
      <Glyph name="search"/>
      <input autoFocus autoComplete="off" inputMode="search" spellCheck={false} role="combobox"
        placeholder="搜索项目名、路径或会话标题" aria-label="搜索项目名、路径或会话标题"
        aria-controls={listId} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={current ? listId + '-' + index : undefined}
        value={query} onChange={e => { setQuery(e.target.value); setActiveKey(''); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !current) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            choose(current);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const offset = e.key === 'ArrowDown' ? 1 : -1;
            setActiveKey(resultKey(results[(index + offset + results.length) % results.length]));
          }
        }}/>
      <button type="button" aria-label="关闭快速查找" onClick={dismiss}><Glyph name="close"/></button>
    </div>
    <ul className="quick-find-list" id={listId} role="listbox" aria-label="查找结果">
      {results.map((result, i) => {
        const isProject = result.kind === 'project';
        const name = isProject ? result.item.name : result.item.title || '未命名会话';
        const detail = isProject ? result.item.path : result.project.name + ' · ' + result.project.path;
        return <li key={resultKey(result)} id={listId + '-' + i} role="option" aria-selected={i === index}
          ref={i === index ? selected : null} onMouseDown={e => e.preventDefault()} onClick={() => choose(result)}>
          <Glyph name={isProject ? 'folder' : 'chat'}/>
          <span className="quick-find-copy">
            <strong title={name}>{name}</strong>
            <small title={detail}>{detail}</small>
          </span>
          <span className="quick-find-kind">{isProject ? '项目' : '会话'}</span>
        </li>;
      })}
    </ul>
    {!current && <p className="quick-find-empty" role="status">
      {workspace.projects.length ? '没有匹配的项目或会话' : '还没有本地项目'}
    </p>}
    <div className="quick-find-footer">
      <span aria-live="polite">{results.length} 个结果</span>
      <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
      <span><kbd>Enter</kbd> 打开</span>
      <span><kbd>Esc</kbd> 关闭</span>
    </div>
  </dialog>;
}
