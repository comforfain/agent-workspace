import {validLocalReport, type LocalReport} from '../shared/local-checks';
import type {ProjectTestReport} from '../shared/project-tests';
import {checkStatus, shortCheckName} from './inspection-summary';
import type {pageOutcome} from './project-tests';
import type {resultVerdict} from './result-verdict';
import './adoption-checks.css';

export type AdoptionChecksProps = {
  slot: string;
  snapshotHash: string;
  local?: LocalReport;
  review?: 'pass'|'changes'|'uncertain';
  assistantIssue?: boolean;
  caution?: boolean;
  unchecked?: boolean;
  incomplete?: boolean;
  projectReport?: ProjectTestReport;
  pageCheck?: ReturnType<typeof pageOutcome>;
  trialIssue?: boolean;
  webpage?: 'issue'|'mismatch';
  verified?: boolean;
  verdict?: ReturnType<typeof resultVerdict>;
};

export function AdoptionChecks({slot, snapshotHash, local, review, assistantIssue, caution, unchecked, incomplete,
  projectReport, pageCheck, trialIssue, webpage, verified, verdict}: AdoptionChecksProps) {
  // 首屏结论只突出一个问题。写入前逐项核对各个来源，未测到的内容不能算失败。
  const issues: string[] = [];
  const pending: string[] = [];
  if (trialIssue) issues.push('你在试用方案 ' + slot + ' 时发现了问题。');
  if (webpage) pending.push(webpage === 'mismatch' ? '网页检查和当前版本对不上。' : '这版的网页操作还需要核实。');

  const checks = local && validLocalReport(local, slot, snapshotHash) ? local.checks : undefined;
  const failed = checks?.filter(item => checkStatus(item) === 'fail') ?? [];
  const skipped = checks?.filter(item => checkStatus(item) === 'skip') ?? [];
  if (failed.length) {
    const name = shortCheckName(failed[0]);
    issues.push(name && failed.length === 1 ? '本机检查中，「' + name + '」没通过。'
      : '本机检查有 ' + failed.length + ' 项没通过' + (name ? '，包括「' + name + '」' : '') + '。');
  }
  if (local && !checks) pending.push('本机检查记录和这版对不上。');
  else if (skipped.length) pending.push('本机检查有 ' + skipped.length + ' 项未核实。');
  else if (unchecked && !failed.length) pending.push('上次的问题还需要核对。');

  if (projectReport?.failed) issues.push('Python 项目补测还有没通过的用例（' + projectReport.failed + ' 项）。');
  if (pageCheck === 'fail') issues.push('网页脚本检查没通过。');
  if (projectReport?.skipped) pending.push('Python 补测跳过了部分测试（' + projectReport.skipped + ' 项）。');
  if (pageCheck === 'unknown' || pageCheck === 'unchecked') pending.push('网页脚本还没检查完。');
  if (incomplete) pending.push('项目测试可能没跑全。');
  if (review === 'changes') issues.push('B 建议修改这版。');
  else if (review === 'uncertain') pending.push('B 检查后还有疑问。');
  else if (caution && !unchecked && !failed.length && !skipped.length) pending.push('之前的检查还有疑问。');
  if (assistantIssue) pending.push('助手提到有检查没通过，请核对助手说明。');

  const scope = verified === false && '这次还没重新验收。这里核对的是文件，不代表功能都能用。';
  if (issues.length || pending.length) return <div className="warning adoption-checks" role="alert">
    <strong>{issues.length ? '建议先取消，修好后再验收' : '建议先取消，核实后再决定'}</strong>
    <ul>{[...issues, ...pending].map(message => <li key={message}>{message}</li>)}</ul>
    {scope && <p>{scope}</p>}
  </div>;
  return <>
    {scope && <p className="warning">{scope}</p>}
    <p className={verdict?.tone === 'warn' ? 'warning' : undefined}>{verdict && verdict.tone !== 'ok' ? verdict.headline + '。' + verdict.detail :
      verified && verdict?.tone === 'ok' ? '本次验收只覆盖试过的功能。' : '建议再试试常用功能。'}</p>
  </>;
}
