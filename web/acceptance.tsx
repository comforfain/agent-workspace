import { useState, type ReactNode } from 'react';
import type { Competition } from '../server/competition-store';
import type { AcceptanceRun, AcceptanceSuite, CaseResult } from '../shared/acceptance';
import { markdownCases } from '../shared/markdown-cases';
import { hasSnapshot, ReviewRecord, SnapshotSummary } from './review';

type PanelProps = {
  competition: Competition; busy: boolean; disabled: boolean; error: string;
  historyId: string; onHistory: (id: string) => void; children?: ReactNode;
  readOnly?: boolean; historyLocked?: boolean;
  onRun: (suite: AcceptanceSuite, expectedRunId: string | null, done?: () => void) => void;
};

const markdownSuite: AcceptanceSuite = {modulePath: 'task-count.mjs', exportName: 'countTasks', cases: markdownCases};
export function defaultSuite(competition: Competition) {
  if (competition.acceptance) return competition.acceptance.suite;
  const hasMarkdown = competition.candidates.some(item => item.executions.at(-1)?.files.some(file => file.path === markdownSuite.modulePath));
  return hasMarkdown ? markdownSuite : undefined;
}
const example = '[{"name":"两数相加","args":[2,3],"expected":5}]';

function Outcome({result}: {result?: CaseResult}) {
  if (!result) return <span className="quiet">未执行</span>;
  if (result.status === 'passed') return <span className="case-pass">通过</span>;
  return <div className="case-failure">
    <strong>{result.status === 'failed' ? '未通过' : '执行出错'}</strong>
    {result.actual !== undefined && <div>实际 <code>{result.actual}</code></div>}
    {result.error && <div>{result.error}</div>}
  </div>;
}

export function Evidence({run, archived = false, readOnly = false}: {run: AcceptanceRun; archived?: boolean; readOnly?: boolean}) {
  const {suite, lanes} = run;
  const total = suite.cases.length;
  const hasFailures = lanes.some(lane => lane.results.some(item => item.status !== 'passed'));
  return <>
    <p><code>{suite.modulePath}</code> · <code>{suite.exportName}()</code> · {total} 个用例</p>
    <p className="quiet">{archived ? '历史验收' : '最近验收'} <time dateTime={run.finishedAt}>{new Date(run.finishedAt).toLocaleString('zh-CN')}</time>
      {' · '}套件 <code title={run.suiteHash}>{run.suiteHash.slice(0, 12)}</code></p>
    {run.legacy && <p className="quiet">旧版验收只记录了模块结果。{!archived && !readOnly && '请在本地复测，生成完整文件快照后再选择或融合方案。'}</p>}
    {!archived && !readOnly && !run.legacy && lanes.some(lane => !hasSnapshot(lane)) && <p className="quiet">缺少文件快照的方案无法选中。请检查工作区并在本地复测。</p>}
    <div className={`worktree-grid acceptance-scores${lanes.length === 3 ? ' three-lanes' : ''}`}>{lanes.map(lane => {
      const complete = !lane.error && lane.results.length === total;
      return <div key={lane.slot}>
        <div className="lane-heading"><strong>工作区 {lane.slot}</strong>
          <strong className={complete && lane.passed === total ? 'case-pass' : 'case-failure'}>
            {complete ? `${lane.passed} / ${total} 通过` : '无法验收'}
          </strong>
        </div>
        <p className="quiet">{lane.elapsedMs} ms{lane.sourceHash && <> · 源文件 <code title={lane.sourceHash}>{lane.sourceHash.slice(0, 12)}</code></>}</p>
        {lane.error && <p className="case-failure">{lane.error}</p>}
        {!run.legacy && <SnapshotSummary lane={lane}/>}
      </div>;
    })}</div>
    <details className="acceptance-results" open={hasFailures}>
      <summary>逐例对比（{total}）</summary>
      <div className="acceptance-table"><table aria-label="独立验收逐例对比">
        <thead><tr><th scope="col">用例</th>{lanes.map(lane => <th key={lane.slot} scope="col">工作区 {lane.slot}</th>)}</tr></thead>
        <tbody>{suite.cases.map((item, index) => {
          const outcomes = lanes.map(lane => lane.results[index]);
          return <tr key={index}>
            <th scope="row"><details open={outcomes.some(result => result && result.status !== 'passed')}>
              <summary>{item.name}</summary>
              <div>参数 <code>{JSON.stringify(item.args)}</code></div>
              <div>预期 <code>{JSON.stringify(item.expected)}</code></div>
            </details></th>
            {lanes.map((lane, i) => <td key={lane.slot}><Outcome result={outcomes[i]}/></td>)}
          </tr>;
        })}</tbody>
      </table></div>
    </details>
  </>;
}

function draftFrom(suite: AcceptanceSuite | undefined, runId: string | null) {
  const cases = suite ? '[\n' + suite.cases.map(item => '  ' + JSON.stringify(item)).join(',\n') + '\n]' : '';
  return {modulePath: suite?.modulePath ?? '', exportName: suite?.exportName ?? '', cases, runId};
}

export function AcceptancePanel({competition, busy, disabled, error, onRun, historyId, onHistory, children, readOnly, historyLocked}: PanelProps) {
  const saved = competition.acceptance;
  const runId = saved?.id ?? null;
  const candidates = competition.candidates ?? [];
  const suite = defaultSuite(competition);
  const [draft, setDraft] = useState<ReturnType<typeof draftFrom> | null>(null);
  const [invalid, setInvalid] = useState('');
  // 草稿绑定开始编辑时的验收记录。其他标签页先完成复测时，保留输入并提示核对。
  const stale = !!draft && draft.runId !== runId;
  const slots = candidates.map(item => item.slot);
  const label = busy ? '正在验收…' : saved ? '重新验收 ' + slots.join('/') : '运行独立验收';
  const past = competition.history?.filter(item => item.id !== runId) ?? [];
  const archivedReview = !competition.review && competition.history?.find(item => item.id === runId)?.review;

  return <section className="acceptance-panel" aria-label="独立验收">
    <div className="lane-heading"><h4>独立验收</h4>
      <span className="task-status" role="status">{historyId ? '历史记录 · 只读' : readOnly ? '验收记录 · 只读' : busy ? '正在验收' : saved ? '已记录结果' : '待验收'}</span>
    </div>
    {saved && (past.length > 0 || historyId) && <div className="task-actions">
      <label className="comparison-picker">验收记录<select value={historyId} disabled={busy || historyLocked} onChange={e => onHistory(e.target.value)}>
        <option value="">第 {past.length + 1} 轮（最新） · {new Date(saved.finishedAt).toLocaleString('zh-CN')}</option>
        {past.map((item, index) => <option key={item.id} value={item.id}>
          第 {past.length - index} 轮 · {new Date(item.finishedAt).toLocaleString('zh-CN')} · {item.suiteHash.slice(0, 8)}{item.legacy && ' · 旧版'}{item.review && ' · 已审查'}
        </option>)}
      </select></label>
      {historyId && <button className="secondary" onClick={() => onHistory('')}>返回最新验收</button>}
    </div>}
    {historyId ? children : readOnly ? saved && <Evidence run={saved} readOnly/> : <>
      {!saved && suite && <p><code>{suite.modulePath}</code> · <code>{suite.exportName}()</code> · {suite.cases.length} 个用例</p>}
      {saved && <Evidence key={saved.id} run={saved}/>}
      {archivedReview && <ReviewRecord review={archivedReview} archived/>}
      <p className="quiet">本地 QuickJS 用同一组用例检查 {slots.join('、')} 当前文件，不调用模型。仅支持无外部依赖的单文件 JavaScript 同步纯函数。每轮结果独立保存。{competition.review && '重新验收后，本次审查意向仅作留档。'}</p>
      {!draft ? <div className="task-actions">
        {suite && <button className="primary" disabled={busy || disabled} onClick={() => onRun(suite, runId)}>{label}</button>}
        <button className={suite ? 'secondary' : 'primary'} disabled={busy || disabled} onClick={() => setDraft(draftFrom(suite, runId))}>
          {suite ? '查看和编辑用例' : '配置验收用例'}</button>
      </div> : <form className="task-form acceptance-editor" onSubmit={e => {
        e.preventDefault();
        if (disabled || stale || busy) return;
        let cases: unknown;
        try {
          // 避免 JSON.stringify 把 1e999 等溢出值静默改成 null 后再验收。
          cases = JSON.parse(draft.cases, (_, value) => {
            if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError();
            return value;
          });
        } catch (reason) {
          setInvalid(reason instanceof RangeError ? '用例数值过大或嵌套层数过多。' : '请输入有效的 JSON，请检查双引号、括号和逗号。');
          return;
        }
        if (!Array.isArray(cases) || cases.length < 1 || cases.length > 64) {
          setInvalid('请提供包含 1 至 64 个用例的 JSON 数组。'); return;
        }
        const bad = cases.findIndex(item => !item || typeof item.name !== 'string' || !item.name.trim()
          || !Array.isArray(item.args) || item.args.length > 16 || !Object.hasOwn(item, 'expected'));
        if (bad !== -1) {
          setInvalid(`第 ${bad + 1} 例需要名称 name、参数数组 args（最多 16 项）和预期值 expected。`); return;
        }
        setInvalid('');
        onRun({modulePath: draft.modulePath.trim(), exportName: draft.exportName.trim(), cases}, draft.runId, () => setDraft(null));
      }}>
        <div className="worktree-grid">
          <label>模块相对路径（.mjs 或 .js）<input required disabled={busy} value={draft.modulePath} placeholder="src/sum.mjs"
            onChange={e => setDraft({...draft, modulePath: e.target.value})}/></label>
          <label>导出函数名<input required disabled={busy} value={draft.exportName} placeholder="sum"
            onChange={e => setDraft({...draft, exportName: e.target.value})}/></label>
        </div>
        <p className="quiet">路径相对于工作区根目录，使用 / 分隔，避开隐藏目录。</p>
        <label>用例 JSON 数组<textarea required disabled={busy} rows={suite ? 8 : 4} spellCheck={false} value={draft.cases}
          placeholder={example} onChange={e => { setDraft({...draft, cases: e.target.value}); setInvalid(''); }}/></label>
        <p className="quiet">每例填写名称 name、参数数组 args（最多 16 项）和预期返回值 expected。最多 64 例，整套不超过 64 KiB。</p>
        {invalid && <p className="warning" role="alert">{invalid}</p>}
        {stale && <div className="warning" role="alert">验收结果已更新，请核对最新记录。
          <button type="button" onClick={() => setDraft({...draft, runId})}>已核对，保留草稿</button></div>}
        <div className="task-actions">
          <button className="primary" disabled={busy || disabled || stale || !draft.modulePath.trim() || !draft.exportName.trim() || !draft.cases.trim()}>{label}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => { setDraft(null); setInvalid(''); }}>取消编辑</button>
        </div>
      </form>}
      {error && <p className="warning" role="alert">{error}</p>}
    </>}
  </section>;
}
