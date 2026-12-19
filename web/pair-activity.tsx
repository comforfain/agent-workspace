import type {PairActivity as Activity, PairRound, PairRun} from '../shared/pair';
import {recentActivity} from '../shared/execution-activity';
import {validLocalReport} from '../shared/local-checks';
import {checkStatus, shortCheckName} from './inspection-summary';
import {changeNote, reportedFailure} from './change-note';
import {effortName} from './chat-model-preferences';

type Member = {state: 'active' | 'waiting' | 'done'; label: string};
type Phase = {A: Member; B: Member};
const roles = {
  writing: {A:{state:'active',label:'修改中'}, B:{state:'waiting',label:'等 A 改完'}},
  reviewing: {A:{state:'done',label:'已交给 B'}, B:{state:'active',label:'检查中'}},
  repairing: {A:{state:'active',label:'修复中'}, B:{state:'waiting',label:'等 A 修好'}},
  rechecking: {A:{state:'done',label:'修复版已交给 B'}, B:{state:'active',label:'复查中'}},
} satisfies Record<string, Phase>;

// 不把上轮、其他阶段或已停止的活动当成本轮新进展。旧服务没有活动记录时，仍可按阶段显示分工。
export function currentActivity(pair: PairRun) {
  const {activity, stage, startedAt} = pair;
  if (!activity || pair.finishedAt || !pair.id || activity.runId !== pair.id || activity.stage !== stage ||
    !Number.isFinite(Date.parse(activity.updatedAt)) || !(Date.parse(activity.updatedAt) >= Date.parse(startedAt)) ||
    !Number.isSafeInteger(activity.count) || activity.count < 0) return;
  if (pair.mode === 'solo' && stage !== 'writing') return;
  if (stage === 'writing' && activity.step === 'baseline') return activity;
  if ((stage === 'writing' || stage === 'repairing') && (activity.step === 'writer' || activity.step === 'local')) return activity;
  if ((stage === 'reviewing' || stage === 'rechecking') && (activity.step === 'review' || activity.step === 'verify')) return activity;
}

function actorStatus(stage:keyof typeof roles, step?:Activity['step']):Phase {
  if (step === 'baseline') return {A:{state:'waiting',label:'等上版检查完'},B:{state:'waiting',label:'等 A 改完'}};
  if (step === 'local') return {A:{state:'done',label:'已结束修改'},B:{state:'waiting',label:'等本机检查'}};
  if (step === 'verify') return {A:roles[stage].A,B:{state:'done',label:'已交回意见'}};
  return roles[stage];
}

// 每轮单独画交接顺序。只有后台已进入的步骤才点亮，不能拿首轮检查证明修复版通过。
function PairRoute({pair, step, saved, resumed}: {pair:PairRun; step?:Activity['step']; saved?:PairRound; resumed:boolean}) {
  const revised = pair.stage === 'repairing' || pair.stage === 'rechecking';
  const reviewing = pair.stage === 'reviewing' || pair.stage === 'rechecking';
  const here = step === 'baseline' ? 'baseline' : step === 'verify' ? 'verify' :
    step === 'local' ? 'local' : reviewing ? 'review' : 'writer';
  const report = reviewing && saved?.localReport && validLocalReport(saved.localReport,'A',saved.snapshotHash)
    ? saved.localReport : undefined;
  const failed = report?.checks.filter(check => check.status === 'fail') ?? [];
  const attention = failed[0] ?? report?.checks.find(check => checkStatus(check) === 'skip');
  const example = attention && shortCheckName(attention);
  const total = !report ? '没有检查记录' : failed.length ? failed.length + ' 项没通过'
    : attention ? '有些内容没测到' : '检查了 ' + report.checks.length + ' 项';
  const local = example ? total + ' · ' + example : total;
  const steps = [
    ...(here === 'baseline' ? [{id:'baseline', name:'核对上版', note:'核对上次的问题'}] : []),
    {id:'writer', name:resumed ? 'A 的已有改动' : revised ? 'A 修问题' : 'A 动手改', note:'只改项目副本'},
    {id:'local', name:'本机检查', note:'核对副本里的改动'},
    ...(pair.mode === 'solo' ? [] : [
      {id:'review', name:resumed ? 'B 继续检查' : revised ? 'B 再检查' : 'B 检查', note:'只读代码，给意见'},
      {id:'verify', name:'核对版本', note:'确认文件没变'},
    ]),
  ];
  const current = steps.findIndex(item => item.id === here);
  return <ol className="progress-route" aria-label={pair.mode === 'solo' ? '单人修改步骤' : revised ? '本轮修复步骤' : '协作步骤'}>
    {steps.map(({id,name,note},i) => {
      const done = i < current;
      const previous = id === 'local' ? local : id === 'review' ? '已收到意见' :
        id === 'writer' && reviewing && saved ? saved.files.length + ' 个文件有改动' : '修改已结束';
      return <li key={id} data-done={done || undefined} data-concern={done && id === 'local' && !!attention || undefined}
        aria-current={i === current ? 'step' : undefined}>{name}
        {i === current && <span className="progress-current" aria-hidden="true">当前</span>}
        <small>{done ? previous : note}</small></li>;
    })}
  </ol>;
}

function UpdateLine({activity}: {activity: Activity}) {
  const {step, count, action, replied, updatedAt} = activity;
  const latest = replied ? '已收到助手的说明' + (count ? ' · 已记录 ' + count + ' 次操作' : '')
    : recentActivity(action,count) ?? (count ? '已记录 ' + count + ' 次操作' : '正在等 A 发来第一条进展');
  const message = step === 'writer' ? latest : step === 'review' ? '正在等 B 给出检查意见'
    : step === 'local' ? '正在核对副本里的文件和改动'
    : step === 'verify' ? '已收到 B 的意见，正在核对文件有没有变'
    : '正在核对上一版的问题和检查记录';
  return <div className="pair-update">
    <span>{message}</span>
    <time dateTime={updatedAt}>{step === 'writer' ? '更新于' : '开始于'} {new Date(updatedAt).toLocaleTimeString('zh-CN',{hour12:false})}</time>
  </div>;
}

function MemberCard({slot, binding, member, note, issueIn, activity}: {
  slot:'A' | 'B'; binding:PairRun['writer']; member:Member; note?:string; activity?:Activity;
  issueIn?:'首轮修改' | '修复记录';
}) {
  return <article className="live-lane pair-member" data-slot={slot} data-state={member.state} aria-label={'助手 ' + slot}>
    <div className="live-caption">
      <strong>{slot}</strong>
      <span className="member-role">{slot === 'A' ? '修改代码' : '检查代码'}</span>
      <span className="live-state">{member.label}</span>
    </div>
    <p className="member-model">{binding.model || '默认模型'}{binding.reasoningEffort && ' · 思考 · ' + effortName(binding.reasoningEffort)}</p>
    {activity && <UpdateLine activity={activity}/>}
    {note && <p className="member-note"><span>助手说明</span>{note}</p>}
    {issueIn && <p className="member-note" data-concern>A 提到有检查没通过，详情见下方「{issueIn}」。</p>}
  </article>;
}

function localNote({localReport, snapshotHash}:PairRound) {
  if (!localReport || !validLocalReport(localReport,'A',snapshotHash)) return;
  const checks = localReport.checks;
  const failed = checks.filter(check => check.status === 'fail').length;
  if (failed) return '本机有 ' + failed + ' 项没通过';
  if (checks.some(check => check.unverified || check.status === 'skip')) return '本机有些项目还没核实';
  return '本机完成了 ' + checks.length + ' 项检查';
}

function reviewNote({review}:PairRound) {
  if (!review) return '没有保存检查意见';
  if (review.verdict === 'pass') return 'B 没发现明显问题';
  if (review.verdict === 'uncertain') return 'B 还有疑问';
  return review.findings.length ? 'B 提出 ' + review.findings.length + ' 个问题' : 'B 建议继续修改';
}

function RepairReasons({round}: {round:PairRound}) {
  const {review, localReport, snapshotHash} = round;
  const findings = review?.findings ?? [];
  const failed = localReport && validLocalReport(localReport,'A',snapshotHash)
    ? localReport.checks.filter(check => check.status === 'fail') : [];
  if (!findings.length && !failed.length) return null;
  return <details className="repair-reasons">
    <summary>为什么要再改一次？
      <span>{findings.length ? 'B 发现的问题 · ' + findings[0].problem : '本机没通过 · ' + failed[0].label}</span>
    </summary>
    <ul>
      <li>这是首轮发现的问题，改完还要再检查。</li>
      {findings.map((item,i) => <li key={'b'+i}><strong>B 的意见</strong>{item.problem}</li>)}
      {failed.map((item,i) => <li key={'local'+i}><strong>本机没通过</strong>{item.label}</li>)}
    </ul>
  </details>;
}

// 只展示已经保存的这轮事实。修复中能看到的是首轮，复查中必须等到修复版有自己的记录。
function RoundFacts({round, revised, reviewed}: {round:PairRound; revised:boolean; reviewed:boolean}) {
  const local = localNote(round);
  return <div className="round-facts">
    <strong>{revised ? '修复版' : '首轮'}</strong>
    <span>改动了 {round.files.length} 个文件</span>
    {reviewed && <span>{reviewNote(round)}</span>}
    {local && <span>{local}</span>}
  </div>;
}

export function PairActivity({pair,activity}: {pair:PairRun; activity?:Activity}) {
  const {stage, rounds, writer, reviewer} = pair;
  if (stage !== 'writing' && stage !== 'reviewing' && stage !== 'repairing' && stage !== 'rechecking') return null;
  const rolesNow = actorStatus(stage,activity?.step);
  const second = stage === 'rechecking';
  const saved = stage === 'writing' ? undefined : rounds[second ? 1 : 0];
  const checker = pair.mode === 'solo' ? null : reviewer;
  const resumed = !!pair.reviewAttempts?.length && (stage === 'reviewing' || second);
  // 本机结论只在步骤中显示。A 自述的问题只指向本轮记录，避免把敏感原文放进进度卡。
  const summary = checker && (stage === 'reviewing' || second) ? saved?.summary : undefined;
  return <>
    <PairRoute pair={pair} step={activity?.step} saved={saved} resumed={resumed}/>
    {saved && stage === 'repairing' && <RepairReasons round={saved}/>}
    <div className="live-lanes pair-members" data-count={checker ? 2 : 1} role="group" aria-label="当前分工">
      <MemberCard slot="A" binding={writer} member={resumed ? {state:'done',label:'本次未重新修改'} : rolesNow.A}
        activity={activity?.step === 'writer' ? activity : undefined}
        note={changeNote(summary)} issueIn={reportedFailure(summary) ? second ? '修复记录' : '首轮修改' : undefined}/>
      {checker && <MemberCard slot="B" binding={checker} member={rolesNow.B} activity={activity?.step === 'review' ? activity : undefined}/>}
    </div>
    {activity && activity.step !== 'writer' && activity.step !== 'review' && <div className="pair-local">
      <strong>工作台</strong><UpdateLine activity={activity}/>
    </div>}
    {saved && stage === 'repairing' && <RoundFacts round={saved} revised={false} reviewed/>}
  </>;
}

export function SavedRounds({pair}: {pair:PairRun}) {
  if (!pair.rounds.length) return null;
  return <ol className="pair-saved" aria-label={pair.savePending ? '尚未完整保存的修改记录' : '保存的修改记录'}>
    {pair.rounds.map((round,index) => <li key={index}>
      <RoundFacts round={round} revised={index > 0} reviewed={pair.mode !== 'solo'}/>
    </li>)}
  </ol>;
}
