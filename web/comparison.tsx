import { useContext, useState, type ReactNode } from 'react';
import type { Candidate, CandidateExecution, Competition } from '../server/competition-store';
import type { AcceptanceLane, AcceptanceRun } from '../shared/acceptance';
import { AgentContext, executionAgentId } from './agents';
import { laneInProgress } from './fusion';
import { fileStatus } from './review';
import './comparison.css';

export const executionStatuses: Record<CandidateExecution['status'], string> = {
  running: '执行中', cancelling: '正在停止', verifying: '正在复测', succeeded: '实现完成',
  failed: '执行失败', cancelled: '已停止', interrupted: '执行中断',
};

export function executionDuration(execution: Pick<CandidateExecution, 'status' | 'startedAt' | 'finishedAt'>) {
  const end = execution.finishedAt ? Date.parse(execution.finishedAt) : laneInProgress(execution) ? Date.now() : NaN;
  const ms = end - Date.parse(execution.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '未记录';
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function ExecutionModel({execution}: {execution: CandidateExecution}) {
  const id = executionAgentId(execution);
  const name = useContext(AgentContext)?.agents.find(agent => agent.id === id)?.name ?? (id === 'codex' ? 'Codex' : id);
  return <span className="execution-model"><strong>{execution.model || 'CLI 默认模型'}</strong>
    <small>{name} · {execution.reasoningEffort || '默认推理档位'}</small></span>;
}

// 方案标记可以复用。验收必须同时匹配候选和执行，才可把结果归到本次模型。
function compareCandidate(candidate: Candidate, run?: AcceptanceRun) {
  const execution = candidate.executions.at(-1);
  const record = run?.lanes.find(item => item.candidateId === candidate.id);
  const lane = !run?.legacy && execution && record?.executionId === execution.id ? record : undefined;
  let unavailable = '未验收';
  if (!execution) unavailable = '无执行记录';
  else if (run?.legacy) unavailable = '旧版验收，需复测';
  else if (record && !lane) unavailable = '验收对应旧执行';
  else if (run && !record) unavailable = run.lanes.some(item => item.slot === candidate.slot) ? '未绑定当前候选' : '本轮未覆盖';
  return {candidate, execution, lane, unavailable};
}

type Column = ReturnType<typeof compareCandidate>;

function TestScore({lane, total}: {lane: AcceptanceLane; total: number}) {
  if (lane.error) return <span className="run-issue" title={lane.error}>无法验收</span>;
  if (!total || lane.results.length !== total) return <>结果不完整</>;
  const failed = lane.results.filter(item => item.status === 'failed').length;
  const errors = lane.results.filter(item => item.status === 'error').length;
  if (total - failed - errors !== lane.passed) return <>结果不一致</>;
  const pass = lane.passed === total;
  return <span className={pass ? 'run-passed' : 'run-issue'}>
    <strong>{lane.passed} / {total} 通过</strong>
    {!pass && <small>{[failed && failed + ' 未通过', errors && errors + ' 出错'].filter(Boolean).join(' · ')}</small>}
  </span>;
}

function ChangeScope({execution}: {execution: CandidateExecution}) {
  const files = execution.files;
  if (!files.length && laneInProgress(execution)) return <>等待执行结果</>;
  if (!files.length && execution.status !== 'succeeded') return <>无改动记录</>;
  const groups = new Map<string, number>();
  for (const file of files) {
    const label = fileStatus(file.status);
    groups.set(label, (groups.get(label) ?? 0) + 1);
  }
  return <>{files.length} 个文件<small>{Array.from(groups, ([label, count]) => label + ' ' + count).join(' · ')}</small></>;
}

function Metrics({columns, run}: {columns: Column[]; run?: AcceptanceRun}) {
  function row(name: string, render: (execution: CandidateExecution, column: Column) => ReactNode) {
    return <tr><th scope="row">{name}</th>{columns.map(column => <td key={column.candidate.id}>
      {column.execution ? render(column.execution, column) : '未记录'}
    </td>)}</tr>;
  }
  function tokens(key: 'inputTokens' | 'cachedInputTokens' | 'outputTokens') {
    return (execution: CandidateExecution) => execution.usage?.[key]?.toLocaleString('zh-CN')
      ?? (laneInProgress(execution) ? '等待上报' : '未提供');
  }
  return <div className="metrics-scroll" role="region" tabIndex={0} aria-label="各方案指标对比">
    <table className="model-metrics" aria-label="各方案最近一次执行与独立验收" style={{minWidth: 104 + 168 * columns.length}}>
      <thead><tr><th scope="col">对比项</th>{columns.map(({candidate, execution}) =>
        <th scope="col" key={candidate.id}>
          <span className="metric-heading"><strong>{candidate.kind === 'fusion' ? '融合 ' : '方案 '}{candidate.slot}</strong>
            <small>{execution ? executionStatuses[execution.status] : '无执行记录'}</small></span>
        </th>)}</tr></thead>
      <tbody>
        {row('模型与档位', execution => <ExecutionModel execution={execution}/>)}
        {row('最新验收', (_, {lane, unavailable}) => lane && run ? <TestScore lane={lane} total={run.suite.cases.length}/> : unavailable)}
        {row('执行耗时', executionDuration)}
        {row('输入 Token', tokens('inputTokens'))}
        {row('其中缓存', tokens('cachedInputTokens'))}
        {row('输出 Token', tokens('outputTokens'))}
        {row('执行结束改动', execution => <ChangeScope execution={execution}/>)}
        {row('验收快照', (_, {lane}) => lane?.snapshot
          ? <>{lane.snapshot.files.length} 个文件 · <code title={lane.snapshot.hash}>{lane.snapshot.hash.slice(0, 10)}</code></>
          : '无关联快照')}
      </tbody>
    </table>
  </div>;
}

// 只识别统一差异格式中的区块正文。文件名头不计入行数，正文里的 +++ 和 --- 仍是真实改动。
export function parsePatch(patch: string) {
  let inHunk = false;
  let added = 0;
  let removed = 0;
  const lines = patch.split('\n').map(text => {
    let kind = '';
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(text)) {
      inHunk = true;
      kind = 'diff-range';
    } else if (inHunk && text.startsWith('+')) {
      added++;
      kind = 'diff-insert';
    } else if (inHunk && text.startsWith('-')) {
      removed++;
      kind = 'diff-remove';
    } else if (!inHunk) kind = 'diff-meta';
    return {text, kind};
  });
  return {lines, added, removed, inHunk};
}

function FilePane({column, path}: {column: Column; path: string}) {
  const {candidate, execution, lane} = column;
  const file = execution?.files.find(item => item.path === path);
  const snapshot = lane?.snapshot;
  const captured = snapshot?.files.find(item => item.path === path);
  const patch = file?.patch ? parsePatch(file.patch) : undefined;
  const empty = !execution ? '无执行记录' : laneInProgress(execution) ? '等待执行结果'
    : file ? '没有可显示的文本差异' : '执行结束时未记录该文件的改动';
  return <article className="diff-pane" aria-label={`工作区 ${candidate.slot} 文件差异`}>
    <header><strong>方案 {candidate.slot}</strong>
      {file && <span>{fileStatus(file.status)}</span>}
      {patch?.inHunk && !file?.truncated && <span className="diff-counts">
        <span className="run-passed">+{patch.added}</span> <span className="run-issue">−{patch.removed}</span>
      </span>}
    </header>
    <p className="diff-snapshot">{!snapshot ? '无关联验收快照' : !captured ? '验收清单未列出该文件'
      : <>验收时 · {fileStatus(captured.status)}{captured.hash && <> · <code title={captured.hash}>{captured.hash.slice(0, 10)}</code></>}</>}</p>
    {patch?.inHunk ? <pre tabIndex={0} aria-label={`工作区 ${candidate.slot} 补丁内容`}>
      {patch.lines.map(({text, kind}, i) => <span className={kind} key={i}>{text}{i < patch.lines.length - 1 && '\n'}</span>)}
    </pre> : <p className="diff-empty">{file?.patch || empty}</p>}
    {file?.truncated && <p className="diff-limit">预览不完整，未统计增删行数。</p>}
  </article>;
}

function DiffExplorer({columns, modulePath}: {columns: Column[]; modulePath?: string}) {
  const [selection, select] = useState('');
  const [wrap, setWrap] = useState(false);
  const names = new Set<string>();
  for (const {execution, lane} of columns) {
    execution?.files.forEach(file => names.add(file.path));
    lane?.snapshot?.files.forEach(file => names.add(file.path));
  }
  const files = [...names].sort();
  if (!files.length) return <p className="comparison-note">当前没有可对比的文件改动。</p>;
  const path = names.has(selection) ? selection : modulePath && names.has(modulePath) ? modulePath : files[0];
  const index = files.indexOf(path);
  return <>
    <div className="diff-toolbar">
      <label>对比文件<select value={path} onChange={event => select(event.target.value)}>
        {files.map(name => <option key={name} value={name}>{name}</option>)}
      </select></label>
      <div>
        <button aria-label="上一个文件" type="button" disabled={index === 0} onClick={() => select(files[index - 1])}>←</button>
        <span>{index + 1} / {files.length}</span>
        <button aria-label="下一个文件" type="button" disabled={index === files.length - 1} onClick={() => select(files[index + 1])}>→</button>
        <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>自动换行</button>
      </div>
    </div>
    <p className="comparison-note">补丁记录各方案执行结束时相对基准的差异。验收清单和校验值取自最近一次验收，后续修改不会更新补丁。</p>
    <div key={path} className={'diff-panes' + (wrap ? ' wrap' : '')} role="region" tabIndex={0} aria-label={`${path} 各方案差异`}>
      {columns.map(column => <FilePane key={column.candidate.id} column={column} path={path}/>)}
    </div>
  </>;
}

export function FileComparison({competition}: {competition: Competition}) {
  const run = competition.acceptance;
  const columns = competition.candidates.map(candidate => compareCandidate(candidate, run));
  if (!columns.length) return null;
  return <section className="model-comparison" aria-label="模型执行结果对比">
    <div className="comparison-heading">
      <h4>方案对比</h4>
      <span>每个方案取最近一次执行{run && <> · 验收模块 <code>{run.suite.modulePath}</code> ·
        {' '}<time dateTime={run.finishedAt}>{new Date(run.finishedAt).toLocaleString('zh-CN')}</time></>}</span>
    </div>
    <Metrics columns={columns} run={run}/>
    <DiffExplorer columns={columns} modulePath={run?.suite.modulePath}/>
  </section>;
}
