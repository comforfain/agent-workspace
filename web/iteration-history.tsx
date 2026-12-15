import type { WebVersions } from '../shared/web-versions';
import { InteractionResults } from './interaction-results';
import { splitRequest } from './iteration-draft';
import { label, labels, originals, usable } from './iteration-state';
import './iteration-history.css';

export function RequestSummary({request}: {request: string}) {
  const {target, text} = splitRequest(request);
  return <>
    <p className="iteration-request">{text}</p>
    {target && <details className="iteration-meta">
      <summary>点选位置 · {target.size === 'desktop' ? '电脑' : '历史预览'} · {target.kind}</summary>
      <code>{target.path}</code>
    </details>}
  </>;
}

export function History({versions, disabled, adopt, view, visible, reuse}: {
  versions: WebVersions; disabled: boolean; adopt: (choice: string) => void; view: (id: string) => void;
  visible?: string; reuse?: (request: string) => void;
}) {
  const {adopted, iterations} = versions;
  return <details className="iteration-history">
    <summary title="切换版本与查看记录">修改记录<span>{iterations.length} 条 · 切换版本</span></summary>
    <div className="iteration-actions" role="group" aria-label="原始方案">
      {originals.map(id => <button key={id} type="button" className="secondary"
        disabled={disabled || id === adopted} onClick={() => adopt(id)}>
        {id === adopted ? '已采纳' : '采纳'}方案 {id}
      </button>)}
    </div>
    {!iterations.length && <p className="quiet">还没有修改记录。</p>}
    {iterations.toSorted((a, b) => b.number - a.number).map(item => {
      const ready = usable(item);
      const current = item.id === adopted;
      const status = item.status === 'succeeded' && !ready ? '检查未确认' : labels[item.status];
      const compare = visible === item.id ? '正在查看' : '查看对比';
      return <article key={item.id} className="iteration-entry" data-adopted={current} aria-label={'优化 ' + item.number}>
        <header>
          <strong>优化 {item.number} · 基于{label(versions, item.baseId)}</strong>
          <span>{current ? '已采纳' : status}</span>
        </header>
        <RequestSummary request={item.request}/>
        {item.exitTimedOut && ready && <p className="quiet">进程收尾超时，已在本机复核文件和交互。</p>}
        {item.error && <p className="warning">{item.error}</p>}
        <div className="iteration-actions">
          {ready && <>
            <button type="button" className="secondary" aria-label={compare + ' · 优化 ' + item.number}
              disabled={disabled || visible === item.id} onClick={() => view(item.id)}>{compare}</button>
            {!current && <button type="button" className="secondary" disabled={disabled}
              onClick={() => adopt(item.id)}>采纳优化 {item.number}</button>}
          </>}
          {reuse && item.request.trim() && <button type="button" className="secondary"
            aria-label={'复用要求 · 优化 ' + item.number} disabled={disabled} onClick={() => reuse(item.request)}>复用要求</button>}
        </div>
        <details className="iteration-meta">
          <summary>模型、工作区和检查记录</summary>
          <p>{[item.model || '默认模型', item.reasoningEffort].filter(Boolean).join(' · ')}</p>
          <p>开始于 <time dateTime={item.startedAt}>{new Date(item.startedAt).toLocaleString('zh-CN')}</time></p>
          <p>{item.path}</p>
          {item.check && <InteractionResults checks={[item.check]}/>}
        </details>
      </article>;
    })}
  </details>;
}
