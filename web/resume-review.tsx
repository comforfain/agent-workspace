import {useId, useState} from 'react';
import {blockedPairModels, type PairRun} from '../shared/pair';
import {AgentPicker, previousChoice, selectableAgent, useAssignment, useDefaultAgent} from './agents';
import './resume-review.css';

type Props = {
  pair: PairRun;
  busy: boolean;
  disabled: boolean;
  start: (body: unknown) => void;
};

export function ResumeReview({pair, busy, disabled, start}: Props) {
  const latest = pair.rounds.at(-1);
  const agent = useDefaultAgent();
  const denied = blockedPairModels(pair);
  const reviewer = useAssignment(undefined, 'readOnly', denied);
  const [opened, setOpened] = useState<string>();
  const controls = useId();
  const consent = useId();
  const usage = useId();
  if (!latest?.snapshotHash || !pair.reviewer) return null;

  // 新一轮即便使用同一个副本，也要重新打开确认卡，不能沿用上次的选择。
  const {snapshotHash} = latest;
  const version = [pair.taskId, pair.id, snapshotHash, pair.finishedAt].join('/');
  const open = opened === version;
  const locked = busy || disabled || !agent;
  const deleted = latest.files.filter(file => file.status === 'deleted').length;
  const edition = pair.rounds.length === 1 ? '首轮修改' : '修复版';

  function toggle() {
    if (busy) return;
    if (open) return setOpened(undefined);
    if (locked) return;
    reviewer.change(previousChoice(selectableAgent(agent, denied), pair.reviewer));
    setOpened(version);
  }
  function confirm() {
    if (!open || locked || !reviewer.allowed) return;
    start({runId: pair.id, snapshotHash, reviewer: reviewer.value, confirmReview: true});
  }

  return <section className="resume-review" aria-label="只让 B 继续检查">
    <div className="resume-review-heading">
      <div>
        <strong>已保存 A 对 {latest.files.length} 个文件的修改记录{deleted > 0 && '，其中删除了 ' + deleted + ' 个'}</strong>
        <p>这版还没有 B 的检查意见。工作台会先核对副本，文件没变就让 B 接着检查{edition}，不用 A 重做。</p>
        {!open && <p>点「继续检查」先选模型。确认后只调用 B 1 次，会用 AI 额度。</p>}
      </div>
      <button type="button" className="secondary" aria-expanded={open} aria-controls={controls}
        disabled={open ? busy : locked} onClick={toggle}>{open ? '取消' : '继续检查'}</button>
    </div>
    <div id={controls} hidden={!open}>
      {open && <div className="resume-review-options">
        <AgentPicker label="B · 只检查，不改文件" slot="B" selection={reviewer} busy={locked}/>
        <div id={consent}>
          <p>B 会看到原需求、最新一条给 A 和 B 的补充说明、验收要求和这版的代码改动。</p>
          <p>发送前会先核对副本，文件变了就不发送。发现问题也不会自动修复。</p>
        </div>
        <div className="resume-review-actions">
          <span id={usage}>只调用 B 1 次，会用你的账号额度。选的模型只用于这次检查。</span>
          <button type="button" className="primary" aria-describedby={consent + ' ' + usage} disabled={locked || !reviewer.allowed}
            onClick={confirm}>{busy ? '正在启动…' : '确认让 B 检查'}</button>
        </div>
      </div>}
    </div>
  </section>;
}
