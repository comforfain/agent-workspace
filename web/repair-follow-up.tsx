import {useId} from 'react';
import type {AppliedRepair, FollowUpResult} from '../shared/follow-up';
import {Glyph} from './workspace-art';
import './repair-follow-up.css';

const labels = {
  regression:'再次出问题', fail:'仍有问题', found:'这次有问题', skip:'这次没测到',
  pass:'通过', improved:'转为通过', checked:'这次通过（开始前没测到）', normal:'开始前已正常',
};

export function RepairStart({repair,openTask,disabled}: {
  repair:AppliedRepair; openTask:(id:string)=>void; disabled:boolean;
}) {
  const id = useId();
  const {choice,sourceTaskId,baseline} = repair;
  const states = {fail:'仍有问题', skip:'没测到', pass:'已经正常'};
  const groups = (['fail','skip','pass'] as const).map(status => ({status,
    items:baseline.issues.filter((_,i) => baseline.before?.[i] === status)})).filter(group => group.items.length);
  return <section className="repair-follow-up" aria-labelledby={id}>
    <header><h4 id={id}>修复前，先看看上次的问题</h4><span>上次用了方案 {choice}</span>
      <button type="button" disabled={disabled} onClick={() => openTask(sourceTaskId)}>查看原任务</button>
    </header>
    <div>从新建任务时的原项目开始，保留后来提交的改动。助手只改副本。</div>
    {groups.length ? <details>
      <summary>
        {groups.map(({status,items}) => <strong key={status} data-status={status}>{items.length} 项{states[status]}</strong>)}
        <span className="follow-up-toggle">查看明细<Glyph name="down"/></span>
      </summary>
      <ul aria-label="开始修复前的本机检查结果" tabIndex={0}>
        {groups.map(({status,items}) => items.map(({file,label},i) => <li key={status+i}>
          <strong data-status={status}>{states[status]}</strong><bdi>{label}</bdi><bdi>{file || '未记录文件名'}</bdi>
        </li>))}
      </ul>
    </details> : <div>上次没有能自动对照的本机检查项。修好后，请再试试你提到的操作。</div>}
    {baseline.incomplete && <p>上次的记录不完整，有些问题还没法核对。</p>}
    {!!baseline.reviewCount && <p>上次助手提出的 {baseline.reviewCount} 条意见还需要单独核对。</p>}
    {(baseline.python || baseline.progress || baseline.staleList) && <p>上次还有补测没通过。修好后可以再确认补测。</p>}
  </section>;
}

// 先看本轮是否通过。只有两次都通过，才可以说开始前就正常。
function category({before,status}: FollowUpResult['rows'][number]): keyof typeof labels {
  if (!before || status === 'skip') return status;
  if (status === 'fail') return before === 'pass' ? 'regression' : before === 'skip' ? 'found' : 'fail';
  return before === 'pass' ? 'normal' : before === 'skip' ? 'checked' : 'improved';
}

export function RepairFollowUp({result,openSource,disabled}: {result: FollowUpResult; openSource?:()=>void; disabled?:boolean}) {
  const id = useId();
  const {choice, rows, reviewCount, incomplete, supplement = []} = result;
  if (!rows.length && !reviewCount && !incomplete && !supplement.length) return null;
  // 仅统计能逐项对照的检查，补测说明和助手意见单独展示。
  const groups = Object.entries(labels).map(([key,label]) => ({label, items:rows.filter(row => category(row) === key)}))
    .filter(group => group.items.length);
  return <section className="repair-follow-up" aria-labelledby={id}>
    <header><h4 id={id}>上次的问题，这次怎么样了？</h4><span>来自原任务方案 {choice}</span>
      {openSource && <button type="button" disabled={disabled} onClick={openSource}>查看原任务</button>}
    </header>
    {rows.length > 0 && <details>
      <summary>
        <span>本机检查</span>
        {groups.map(({label,items}) => <strong key={label} data-status={items[0].status}>{items.length} 项{label}</strong>)}
        <span className="follow-up-toggle">逐项核对<Glyph name="down"/></span>
      </summary>
      <ul aria-label="上次各项问题的本机检查结果" tabIndex={0}>
        {groups.map(({label:message,items}) => items.map(({file,label,status}, index) => <li key={message + index}>
          <strong data-status={status}>{message}</strong>
          <bdi>{label}</bdi>
          <bdi>{file || '未记录文件名'}</bdi>
        </li>))}
      </ul>
    </details>}
    {incomplete && <p>上次的记录不完整，无法核对所有问题。</p>}
    {supplement.map((line, index) => <p key={index}>{line}</p>)}
    {reviewCount > 0 && <p>助手 B 上次提出的 {reviewCount} 条意见还需要你核对，本机检查不能逐条确认。</p>}
  </section>;
}
