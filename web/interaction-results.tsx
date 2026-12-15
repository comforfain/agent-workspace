import { interactionFailed, needsRepair, type AutomaticCheck, type InteractionTrial } from '../shared/automatic';
import './interaction-results.css';

export function action({kind, ordinal}: InteractionTrial) {
  const target = '第 ' + ordinal + ' 个';
  switch (kind) {
    case 'button': return '点击' + target + '按钮';
    case 'checkbox': return '切换' + target + '复选框';
    case 'radio': return '选择' + target + '单选项';
    case 'text': return '在' + target + '输入框里打字';
    case 'select': return '更改' + target + '下拉框的选项';
  }
}

export const observations = {
  changed: '页面有变化',
  'input-only': '只有输入或选择变了',
  unchanged: '没看到变化',
  empty: '页面变空',
  error: '报错',
  skipped: '已跳过',
};

function brief(trials: InteractionTrial[]) {
  // 优先点出具体问题，避免其他操作的变化掩盖报错或空白页。
  const issues = trials.filter(interactionFailed);
  if (issues.length) {
    const first = issues[0];
    return action(first) + '后' + observations[first.outcome] +
      (issues.length > 1 ? '，另有 ' + (issues.length - 1) + ' 项异常' : '');
  }
  const parts: string[] = [];
  for (const outcome of ['changed', 'input-only', 'unchanged', 'skipped'] as const) {
    const count = trials.filter(trial => trial.outcome === outcome).length;
    if (count) parts.push(outcome === 'skipped' ? '跳过 ' + count + ' 项' : count + ' 次' + observations[outcome]);
  }
  return parts.join('，');
}

export function RepairSummary({before, after}: {before: AutomaticCheck[]; after: AutomaticCheck[]}) {
  return <div className="repair-summary">
    {before.map(original => {
      const current = after.find(item => item.slot === original.slot);
      const verdict = !current || needsRepair(current) ? '复验仍有问题' : current.unconfirmed
        ? '复验未能确认问题已解决，请试用当前版本' : '复验未再发现同类问题';
      return <p key={original.slot}>
        <strong>方案 {original.slot} 已尝试修复一次</strong>
        <span>{original.ok ? brief(original.trials) : '首屏未能显示'}，{verdict}。</span>
      </p>;
    })}
  </div>;
}

export function InteractionResults({checks}: {checks: AutomaticCheck[]}) {
  if (!checks.length) return null;
  return <div className="interaction-results" role="group" aria-label="操作检查结果">
    {checks.map(({slot, ok, detail, trials}) => {
      const label = <strong>方案 {slot}</strong>;
      if (!ok || !trials.length) return <div key={slot} className="interaction-row">
        {label}<span className={ok ? undefined : 'interaction-issue'}>{ok ? '页面有内容，没找到能自动试用的控件' : detail}</span>
      </div>;
      return <details key={slot}>
        <summary className="interaction-row">
          {label}<span className={trials.some(interactionFailed) ? 'interaction-issue' : undefined}>{brief(trials)}</span>
          <span className="interaction-toggle">详情</span>
        </summary>
        <ul aria-label={'方案 ' + slot + ' 的操作详情'}>
          {trials.map(trial => <li key={trial.kind + trial.ordinal}>
            <span>{action(trial)}</span>
            <span className={interactionFailed(trial) ? 'interaction-issue' : undefined}>{observations[trial.outcome]}</span>
          </li>)}
        </ul>
      </details>;
    })}
  </div>;
}
