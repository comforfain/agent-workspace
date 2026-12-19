import {useContext, useImperativeHandle, useState, type Ref} from 'react';
import type {FollowUpSource} from '../shared/follow-up';
import type {PairRun} from '../shared/pair';
import {recommendedWriter, type AutomaticAssignments} from '../shared/automatic-plan';
import {modelDeniedMessage} from '../shared/model-access';
import type {ChatModelPreferences} from './chat-model-preferences';
import {matches, TeamModels, useTeam} from './team-models';
import {AgentContext, AgentPicker, ModelHint, modelLabel, selectableAgent, useAssignment} from './agents';
import {workPlan, type WorkMode} from './work-plan';
import type {ManualModels} from './manual-request';
import {Glyph} from './workspace-art';
import './manual-approval.css';

type SetupProps = {
  chatModels?: ChatModelPreferences;
  modelRef?: Ref<ManualModels>;
  disabled: boolean;
  busy: boolean;
  start: (body: unknown) => void;
};
type StartProps = SetupProps & {retry?: PairRun; draft?: boolean; hidden?: boolean};

function rejectedWriters(retry?: PairRun) {
  return retry && [retry.writer, ...(retry.rejectedAttempts ?? []).map(item => item.writer)];
}

export function SoloStart({busy, disabled, start, retry, chatModels, draft, hidden, modelRef}: StartProps) {
  const directory = useContext(AgentContext);
  const denied = rejectedWriters(retry);
  const suggestion = directory && recommendedWriter(directory.agents.map(item => selectableAgent(item, denied)), directory.defaultAgentId);
  const writer = useAssignment(chatModels?.A ?? suggestion?.A, 'write', denied);
  useImperativeHandle(hidden ? null : modelRef, () => ({A:writer.value}), [writer.value]);
  if (hidden) return null;
  const fromChat = !chatModels?.savedForTask && chatModels?.A && matches(writer.value, chatModels.A);
  const locked = busy || disabled || !directory?.canStartSolo;
  const recommended = !!suggestion && matches(writer.value, suggestion.A);
  return <div className="pair-setup">
    {retry && <div className="pair-retry" role="status">
      <strong>上次没能开始修改</strong>
      <p>{modelDeniedMessage(retry.writer.model!)}</p>
      <p>原来的要求和失败记录都在。换个模型再确认，仍然只调用一次。</p>
    </div>}
    <section className="team-models solo-model" aria-label="单人修改模型">
      <details>
        <summary>
          <span className="team-title">{!writer.allowed ? '需要调整' : recommended ? '推荐模型' : '当前模型'}</span>
          <span className="team-member"><b>A</b><span><strong>修改代码</strong><span>{modelLabel(writer)}</span></span></span>
          <span className="team-toggle">调整模型<Glyph name="down"/></span>
        </summary>
        <div className="team-options">
          <AgentPicker slot="A" label="A · 单人修改" selection={writer} busy={locked}/>
          <ModelHint/>
        </div>
      </details>
      <div className="team-advice" data-valid={writer.allowed}>
        {writer.allowed ? <span>{fromChat && 'A 沿用聊天里的设置。'}只改一次。工作台会在本机检查，发现问题也不会自动再改。</span>
          : <span role="alert">{suggestion ? '上次选择的模型或档位已不可用，请换个模型。' : '没有能修改文件的可用助手，请检查本机安装和账号。'}</span>}
        {suggestion && !recommended && <button type="button" disabled={locked} onClick={() => writer.change(suggestion.A)}>
          {writer.allowed ? '恢复推荐' : '换用推荐模型'}</button>}
      </div>
    </section>
    <div className="pair-consent">
      <div id="solo-consent">
        <strong>{workPlan('solo').limit}</strong> · 会用你账号里的额度
        {draft ? <p>A 只改副本，会看到需求、检查标准和项目代码。请别放入密码或密钥。本机检查不调用 AI。</p> : <>
          <p>助手只改副本，原项目保持原样。没有第二位助手复核，建议你亲自试一下。</p>
          <p>助手会收到你的要求、检查标准和最新一条给「A 和 B」的补充说明。请别放入密码或密钥。</p>
        </>}
      </div>
      <button type="button" className="primary" aria-describedby="solo-consent" disabled={locked || !writer.allowed}
        onClick={() => start({mode:'solo', writer:writer.value, confirmWrite:true, retryRunId:retry?.id})}>
        {busy ? '正在启动…' : retry ? '确认换模型并单人重试' : '确认并开始单人修改'}
      </button>
    </div>
  </div>;
}

export function PairStart({busy, disabled, start, continuation, retry, chatModels, draft, hidden, modelRef}: StartProps & {continuation?: FollowUpSource}) {
  const team = useTeam('pair', {denied: rejectedWriters(retry), chatModels});
  useImperativeHandle(hidden ? null : modelRef, () => ({A:team.first.value,B:team.second.value}), [team.first.value,team.second.value]);
  if (hidden) return null;
  const locked = busy || disabled;
  return <div className="pair-setup">
    {retry && <div className="pair-retry" role="status">
      <strong>A 没能开始修改，B 还没开始检查</strong>
      <p>{modelDeniedMessage(retry.writer.model!)}</p>
      <p>原来的要求和失败记录都在。你可以调整下面的模型，点确认后才会重新开始。</p>
    </div>}
    {!draft && <p>{continuation && retry ? '工作台会先核对之前的副本。内容没变，A 才会接着改方案 ' + continuation.choice + '，B 再检查。'
      : continuation ? '确认开始后，工作台先把方案 ' + continuation.choice + ' 的改动复制到新副本。A 会接着改，原来那版还在。'
      : 'A 在项目副本里改代码，B 帮你检查。'}工作台也会在这台电脑上试一试能测的功能。B 或工作台发现明确问题时，A 最多再改一次，然后一起复查。</p>}
    {continuation && <p className="quiet">每轮修改后都会对照原方案的本机检查。之前没通过的项目，会单独列出复验结果。项目补测仍需你确认。</p>}
    <TeamModels team={team} busy={locked}/>
    <div className="pair-consent">
      <div id="pair-consent">
        <strong>{workPlan('pair').limit}</strong> · 会用你账号里的额度
        {draft ? <>
          <p>通常 2 次，A 修改副本、B 复核各 1 次。发现明确问题时，A 最多再改一次，有新改动才请 B 再看。本机检查不调用 AI。</p>
          <p>两人会看到需求、检查标准和相关代码。请别放入密码或密钥。</p>
        </> : <>
          <p>AI 会看到你的要求、检查标准和最新一条给「A 和 B」的补充说明。B 还会看到改过的代码。请别放入密码或密钥。</p>
          <p>原项目不会自动改动。AI 检查完后，建议你再试一下。</p>
        </>}
      </div>
      <button type="button" className="primary" aria-describedby="pair-consent"
        disabled={locked || !team.allowed} onClick={() => start({
          writer: team.first.value, reviewer: team.second.value, confirmWrite: true, confirmReview: true, confirmRepair: true,
          seedHash: continuation?.snapshotHash, retryRunId: retry?.id,
        })}>{busy ? '正在启动…' : retry ? '确认换模型并重新开始' : '确认并开始双人协作'}</button>
    </div>
  </div>;
}

export type RepairChoice = {enabled: boolean; change: (enabled: boolean) => void};

export function CompareStart({chatModels, hidden, disabled, busy, start, draft, repairChoice, modelRef}: {
  modelRef?: Ref<ManualModels>;
  chatModels?: ChatModelPreferences; hidden: boolean; disabled: boolean; busy: boolean; draft?: boolean;
  repairChoice?: RepairChoice;
  start: (assignments: AutomaticAssignments, allowRepair: boolean) => void;
}) {
  // 新建任务时与上方计划共用同一开关。已有任务单独打开时由面板管理。
  const [localRepair, changeLocalRepair] = useState(true);
  const {enabled:allowRepair, change:setAllowRepair} = repairChoice ?? {enabled:localRepair, change:changeLocalRepair};
  const {limit} = workPlan('compare', allowRepair);
  const team = useTeam('compare', {chatModels});
  useImperativeHandle(hidden ? null : modelRef, () => ({A:team.first.value,B:team.second.value}), [team.first.value,team.second.value]);
  if (hidden) return null;
  const locked = busy || disabled;
  const confirm = <button type="button" className="primary" disabled={locked || !team.allowed}
    aria-describedby="compare-consent" onClick={() => start({A: team.first.value, B: team.second.value}, allowRepair)}>
    {busy ? '正在启动…' : '确认让两人各做一版'}</button>;
  return <div className={draft ? 'pair-setup' : 'approval-panel'}>
    {!draft && <p>两位助手只改各自的副本，原项目不变。两人都会收到你的要求、检查标准和最新一条给「A 和 B」的补充说明。请别放入密码或密钥。</p>}
    <TeamModels team={team} busy={locked}/>
    <label className="result-agree"><input type="checkbox" checked={allowRepair} disabled={locked}
      onChange={e => setAllowRepair(e.target.checked)}/>检查出问题时，让对应的助手再改一次</label>
    {draft ? <div className="pair-consent">
      <div id="compare-consent">
        <strong>{limit}</strong> · 会用你账号里的额度
        <p>两人在各自的副本上各做一版，共 2 次。{allowRepair ? '发现明确问题时，最多各修一次。' : '发现问题时只告诉你。'}本机检查不调用 AI。</p>
        <p>两人会看到需求、检查标准和相关代码。请别放入密码或密钥。</p>
      </div>
      {confirm}
    </div> : <>
      <p id="compare-consent">{limit}，会用你账号里的额度。检查在这台电脑上进行。{allowRepair
        ? '需要修复时，助手会收到问题说明。改完再检查一次，然后停下。'
        : '发现问题只告诉你，不会让助手再改。'}</p>
      {confirm}
    </>}
  </div>;
}

export function ManualApproval({mode, repairChoice, ...props}: SetupProps & {mode: WorkMode; repairChoice?: RepairChoice}) {
  // 三种分工各自保留模型设置，未选中的分工不渲染按钮，切换时也不会发请求。
  return <div className="manual-approval pair-panel">
    <SoloStart {...props} draft hidden={mode !== 'solo'}/>
    <PairStart {...props} draft hidden={mode !== 'pair'}/>
    <CompareStart {...props} draft hidden={mode !== 'compare'} repairChoice={repairChoice}
      start={(assignments, confirmRepair) => props.start({confirmWrite:true, confirmRepair, assignments})}/>
  </div>;
}
