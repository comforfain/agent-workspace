import { hasFailures, notVerified, recommendChecks, type LocalReport } from '../shared/local-checks';
import type { TestInventory } from '../shared/test-inventory';
import { TestCoverage } from './test-coverage';
import './check-report.css';

type Item = LocalReport['checks'][number];
type Props = {
  reports: LocalReport[];
  applied?: boolean;
  testInventory?: TestInventory;
  supplemented?: boolean;
  pageChecks?: boolean;
  previous?: LocalReport;
  priorReports?: LocalReport[];
  review?: 'pass' | 'changes' | 'uncertain';
};
const statusText = {pass: '通过', fail: '没通过', skip: '没测到'};
const priority = {fail: 0, skip: 1, pass: 2};

function recap(previous: LocalReport, current: LocalReport) {
  const issues = previous.checks.filter(item => item.status === 'fail');
  if (!issues.length) return '修改后又检查了一遍。';
  // 同一检查可能用于多个文件。改名、没测到和缺少记录都不能算作已修好。
  const key = (item: Item) => JSON.stringify([item.file, item.id]);
  const latest = new Map(current.checks.map(item => [key(item), item.status]));
  const counts = {pass: 0, fail: 0, skip: 0};
  for (const item of issues) counts[latest.get(key(item)) ?? 'skip']++;
  const results = [
    counts.pass && counts.pass + ' 项通过',
    counts.fail && counts.fail + ' 项仍有问题',
    counts.skip && counts.skip + ' 项没测到',
  ];
  return '上次没通过的 ' + issues.length + ' 项，这次有 ' + results.filter(Boolean).join('，') + '。';
}

function Checklist({checks, title}: {checks: Item[]; title: string}) {
  if (!checks.length) return <p>这版没有检查记录。</p>;
  return <ul aria-label={title} tabIndex={0}>
    {checks.toSorted((a, b) => priority[a.status] - priority[b.status]).map((item, index) =>
      <li key={index}>
        <strong data-check={item.status}>{statusText[item.status]}</strong>
        <div>
          <strong>{item.label}</strong>
          <p>{item.detail}</p>
          {item.status === 'fail' && item.fix && <p className="check-fix">建议这样改 · {item.fix}</p>}
          {item.file && <code><bdi>{item.file}</bdi></code>}
        </div>
      </li>)}
  </ul>;
}

function ReportRow({report, previous}: {report: LocalReport; previous?: LocalReport}) {
  const {checks, slot} = report;
  const counts = {pass: 0, fail: 0, skip: 0};
  for (const item of checks) counts[item.status]++;
  const attention = checks.find(item => item.status === 'fail') ?? checks.find(item => item.status === 'skip');
  const name = '方案 ' + slot;
  return <div className="check-row">
    {previous && <p className="check-recap">{name} · {recap(previous, report)}</p>}
    <details>
      <summary>
        <strong>{name}</strong>
        {(['pass', 'fail', 'skip'] as const).map(status => counts[status] > 0 &&
          <span key={status} data-check={status}>{counts[status]} 项{statusText[status]}</span>)}
        {!checks.length && <span>没有检查记录</span>}
        {attention && <span className="check-first" data-check={attention.status}>
          {attention.status === 'fail' ? attention.detail || attention.label : '没测到「' + attention.label + '」'}
        </span>}
        <span className="check-more">查看详情</span>
      </summary>
      <Checklist checks={checks} title={name + ' 的检查结果'}/>
      {previous && <details className="check-previous">
        <summary>查看上次的结果</summary>
        <Checklist checks={previous.checks} title={name + ' 上次的检查结果'}/>
      </details>}
    </details>
  </div>;
}

export function CheckReport({reports, previous, priorReports, review, applied, testInventory, supplemented, pageChecks}: Props) {
  if (!reports.length) return null;
  const result = recommendChecks(reports, review, testInventory);
  if ((supplemented || pageChecks && (!testInventory || testInventory.status === 'complete')) && (!review || review === 'pass')) {
    // 项目补测另有结论。这里仅概括工作台自己做过的检查，不据此推荐使用哪一版。
    if (!reports.some(notVerified)) {
      const tried = recommendChecks(reports).tone === 'ok';
      result.headline = tried ? '试过的操作都正常' : '工作台只检查了部分内容';
      result.tone = tried ? 'ok' : 'neutral';
      result.detail = '项目自带的测试单独列在「项目补测」里。';
    } else if (reports.some(hasFailures) && !reports.every(hasFailures)) {
      result.headline = '方案 ' + reports.filter(hasFailures).map(r => r.slot).join('、') + ' 还有问题';
      result.tone = 'warn';
      result.detail = '请先查看下方没通过的检查。';
    }
  }
  const operationsPassed = !supplemented && applied && testInventory && testInventory.status !== 'complete' &&
    recommendChecks(reports, review).tone === 'ok';
  return <section className="check-report" aria-label="自动检查结果" data-tone={result.tone}>
    <div role="status" className="check-verdict">
      <span>自动检查</span>
      <strong>{!applied ? result.headline : reports.some(hasFailures) ? '已用的这版还有问题，建议先修复' :
        operationsPassed ? '试过的操作都正常，项目自带的测试还要单独确认' :
        result.tone === 'ok' ? '已用的这版，试过的操作都正常' : '已用的这版还有需要确认的地方'}</strong>
      <p>{applied ? '检查的是当时用到原项目的方案 ' + reports[0].slot + '。之后的改动不在这次检查里。' : result.detail}</p>
    </div>
    <TestCoverage inventory={testInventory} result supplemented={supplemented}/>
    {reports.map(report => {
      const prior = priorReports?.find(item => item.slot === report.slot) ?? previous;
      const compare = prior?.slot === report.slot && prior.version === report.version &&
        prior.snapshotHash !== report.snapshotHash;
      return <ReportRow key={report.slot + report.snapshotHash} report={report} previous={compare ? prior : undefined}/>;
    })}
  </section>;
}
