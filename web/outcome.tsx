import { useState } from 'react';
import type { Competition } from '../server/competition-store';
import type { AcceptanceCase, AcceptanceRun, CaseResult } from '../shared/acceptance';
import './outcome.css';

type Column = {id: string; slot: string; results?: CaseResult[]};

function counts(value: unknown) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return;
  const {total, done, open} = value as Record<string, unknown>;
  if (typeof total === 'number' && typeof done === 'number' && typeof open === 'number') return {total, done, open};
}

function TextValue({text}: {text: string}) {
  const compact = text.length > 240 || text.split('\n').length > 7;
  return compact ? <details className="outcome-long">
    <summary>展开内容（{text.length.toLocaleString('zh-CN')} 字符）</summary><code>{text}</code>
  </details> : <code>{text}</code>;
}

function Value({value, markdown}: {value: unknown; markdown: boolean}) {
  const tasks = markdown && counts(value);
  if (!tasks) return <TextValue text={JSON.stringify(value)}/>;
  return <span className="outcome-counts">
    <span>共 <b>{tasks.total}</b> 项</span><span>已完成 <b>{tasks.done}</b></span><span>待办 <b>{tasks.open}</b></span>
  </span>;
}

function Input({args, markdown}: {args: unknown[]; markdown: boolean}) {
  const input = args[0];
  if (args.length !== 1 || typeof input !== 'string') return <TextValue text={JSON.stringify(args)}/>;
  if (!input.length) return <span className="outcome-tip">空字符串</span>;
  // 保留 Markdown 原始缩进与换行。纯空白输入、制表符和不换行空格需要可见提示。
  const blank = !input.trim();
  if (!blank && !markdown) return <TextValue text={JSON.stringify(input)}/>;
  const hints = [
    blank && input.includes(' ') && '· 空格',
    input.includes('\t') && '⇥ 制表符',
    input.includes('\u00a0') && '⍽ 不换行空格',
    input.includes('\r\n') && 'CRLF 换行',
    /(?<!\r)\n/.test(input) && 'LF 换行',
  ].filter(Boolean);
  const visible = input.replaceAll('\u00a0', '⍽').replaceAll('\t', blank ? '⇥' : '⇥ ').replace(/\r(?!\n)/g, '␍');
  return <>
    <TextValue text={blank ? visible.replaceAll(' ', '·').replace(/\r?\n/g, '↵\n') : visible}/>
    {!!hints.length && <small className="outcome-tip">{hints.join(' · ')}</small>}
  </>;
}

function Result({result, markdown}: {result?: CaseResult; markdown: boolean}) {
  if (!result) return <span className="outcome-tip">暂无本轮结果</span>;
  const passed = result.status === 'passed';
  let actual;
  if (result.actual !== undefined) {
    // 失败时执行器可能截断 JSON。保留原始片段，避免补全成未经验证的值。
    try { actual = <Value value={JSON.parse(result.actual)} markdown={markdown}/>; }
    catch { actual = <TextValue text={result.actual}/>; }
  }
  return <>
    <strong className={passed ? 'outcome-pass' : 'outcome-fail'}>
      {passed ? '符合预期' : result.status === 'failed' ? '未通过' : '执行出错'}
    </strong>
    {actual}
    {result.error && <TextValue text={result.error}/>}
    {!passed && !actual && !result.error && <span className="outcome-tip">未记录输出</span>}
  </>;
}

function priority(item: AcceptanceCase, index: number, columns: Column[], markdown: boolean): number {
  const recorded = columns.flatMap(col => col.results?.[index] ?? []);
  if (!recorded.length) return -1;
  const pass = recorded.filter(row => row.status === 'passed').length;
  if (pass && pass < recorded.length) return 6;
  if (!pass) {
    const distinct = new Set(recorded.map(row => JSON.stringify([row.status, row.actual, row.error])));
    return distinct.size > 1 ? 5 : 4;
  }
  // 全通过时先展示能同时说明待办和完成的短示例，避免默认停在空输入上。
  const tasks = markdown && counts(item.expected);
  const input = item.args[0];
  if (typeof input === 'string' && !input.trim()) return 0;
  if (tasks && tasks.done > 0 && tasks.open > 0 && typeof input === 'string') {
    return /[\t\r]/.test(input) || input.length > 240 || input.split('\n').length > 7 ? 2 : 3;
  }
  return 1;
}

function Examples({run, columns}: {run: AcceptanceRun; columns: Column[]}) {
  const {cases, exportName} = run.suite;
  const markdown = exportName === 'countTasks';
  const [choice, setChoice] = useState<number>();
  const scores = cases.map((item, i) => priority(item, i, columns, markdown));
  const best = Math.max(...scores);
  if (best < 0) return null;
  const index = choice !== undefined && cases[choice] ? choice : scores.indexOf(best);
  const item = cases[index];
  const complete = columns.length > 1 && columns.every(col => cases.every((_, i) => col.results?.[i]));
  const allPassed = complete && columns.every(col => col.results!.every(result => result.status === 'passed'));
  const equalScores = complete && new Set(columns.map(col => col.results!.filter(r => r.status === 'passed').length)).size === 1;
  return <section className="outcome" aria-label="看效果">
    <div className="outcome-tools">
      <h4>看效果</h4>
      <select value={index} aria-label="切换验收示例" onChange={event => setChoice(Number(event.target.value))}>
        {cases.map((example, i) => <option key={i} value={i}>{i + 1} / {cases.length} · {example.name}</option>)}
      </select>
    </div>
    <div className="outcome-body" key={index} aria-live="polite">
      <div className="outcome-input"><strong>示例输入</strong><Input args={item.args} markdown={markdown}/></div>
      <dl className="outcome-values">
        <div><dt>预期结果</dt><dd><Value value={item.expected} markdown={markdown}/></dd></div>
        {columns.map(col => <div key={col.id}>
          <dt>方案 {col.slot}</dt><dd><Result result={col.results?.[index]} markdown={markdown}/></dd>
        </div>)}
      </dl>
    </div>
    {equalScores && <p className="outcome-note">{allPassed
      ? '本轮 ' + cases.length + ' 个示例中，各方案均符合预期，未发现结果差异。'
      : '各方案通过的示例数量相同，可切换示例核对每个结果。'}</p>}
  </section>;
}

export function Outcome({competition}: {competition: Competition}) {
  const run = competition.acceptance;
  if (!run || run.legacy) return null;
  const columns = competition.candidates.map(({id, slot, executions}) => {
    const execution = executions.at(-1);
    const lane = execution && run.lanes.find(row =>
      row.candidateId === id && row.executionId === execution.id && row.slot === slot);
    return {id, slot, results: lane && !lane.error ? lane.results : undefined};
  });
  return <Examples key={run.id} run={run} columns={columns}/>;
}
