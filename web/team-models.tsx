import { useContext } from 'react';
import type { AgentSelection } from '../shared/agents';
import { automaticAssignments, type AutomaticAssignments, type TeamMode } from '../shared/automatic-plan';
import { AgentContext, AgentPicker, ModelHint, modelLabel, selectableAgent, useAssignment, type DeniedModel } from './agents';
import type { ChatModelPreferences } from './chat-model-preferences';
import { Glyph } from './workspace-art';
import './team-models.css';

export function matches(value: AgentSelection, other: AgentSelection) {
  return value.agentId === other.agentId && value.model === other.model && value.reasoningEffort === other.reasoningEffort;
}

export function useTeam(mode: TeamMode, options: {
  draft?: AutomaticAssignments; denied?: DeniedModel[]; chatModels?: ChatModelPreferences;
} = {}) {
  const directory = useContext(AgentContext);
  const {draft, denied} = options;
  // 失败记录可能比模型目录先到，两个位置都要避开本任务被拒过的型号。
  const agents = directory?.agents.map(agent => selectableAgent(agent, denied)) ?? [];
  const plan = directory && automaticAssignments(agents, directory.defaultAgentId, mode);
  // 新任务如果连默认型号都不可用，先展示替代方案，等用户点选。重试页已明确要求换型号。
  const confirmAlternative = mode !== 'automatic' && !denied && plan?.A.model !== undefined;
  // 只为新建的手动任务预填聊天里选过的角色。失效的选择仍需用户确认替换。
  const chat = mode !== 'automatic' && !draft && !denied ? options.chatModels : undefined;
  const first = useAssignment(draft?.A ?? chat?.A ?? (confirmAlternative ? {agentId: plan.A.agentId} : plan?.A), 'write', denied);
  const second = useAssignment(draft?.B ?? chat?.B ?? plan?.B, mode === 'pair' ? 'readOnly' : 'write', denied);
  const recommended = !!plan && matches(first.value, plan.A) && matches(second.value, plan.B);
  const allowed = first.allowed && second.allowed && (mode !== 'automatic' || !!plan);

  // 刷新目录只重新校验。用户手选的配置、已有草稿和待确认的请求都不能被静默替换。
  function restore() {
    if (!plan) return;
    first.change(plan.A);
    second.change(plan.B);
  }
  const label = (value: AgentSelection) => modelLabel({agent: agents.find(agent => agent.id === value.agentId), value});
  const replacement = !allowed && plan ? 'A 用 ' + label(plan.A) + '，B 用 ' + label(plan.B) : undefined;
  const fromChat = chat?.savedForTask ? '' : [chat?.A && matches(first.value, chat.A) && 'A', chat?.B && matches(second.value, chat.B) && 'B']
    .filter(Boolean).join('、');
  return {mode, first, second, allowed, recommended, plan, replacement, restore, fromChat};
}

type Team = ReturnType<typeof useTeam>;
type TeamProps = {team: Team; busy: boolean};

function explanation({first, second, mode, plan, recommended, allowed, replacement, fromChat}: Team) {
  const pair = mode === 'pair';
  if (!allowed) {
    if (!plan) {
      if (pair && !second.canRun) return '负责检查的助手暂时不能只读查看文件，双人协作还不能开始。';
      if (!first.canRun || !second.canRun) return '暂时找不到能改文件、也能随时停止的助手。请检查本机安装。';
      return '暂时没有可用的型号。请检查登录的账号，或展开「调整模型」查看其他选择。';
    }
    const blocked = [first, second].some(item => item.defaultBlocked && !item.value.model);
    return (blocked ? '默认模型不可用。' : '上次选的模型或档位已不可用。') + '建议改为 ' + replacement + '。';
  }
  const a = first.value.model ?? first.agent?.defaultModel?.model;
  const b = second.value.model ?? second.agent?.defaultModel?.model;
  if (!a || !b) return '有助手沿用本机默认设置，开始前无法确定具体型号。';
  if (a === b) return pair ? '两位助手用同一型号，分开工作。B 只检查，不改文件。' : '两位助手用同一型号，分别在自己的副本里做一版。';
  if (!recommended) return fromChat ? '这里调整模型只影响这次任务。' : '按你选的搭配执行。';
  const primary = first.value.model ? '' : 'A 沿用工作台默认设置。';
  return primary + (pair ? '两人用不同的模型，B 从另一个角度检查 A 的改动。' : '两人用不同的模型各做一版，方便你对比效果。');
}

export function TeamAdvice({team, busy}: TeamProps) {
  const {allowed, recommended, plan, restore, fromChat} = team;
  return <div className="team-advice" data-valid={allowed}>
    <span role={allowed ? 'status' : 'alert'}>{allowed && fromChat && fromChat + ' 沿用聊天里的设置。'}{explanation(team)}</span>
    {plan && !recommended && <button type="button" disabled={busy} onClick={restore}>
      {allowed ? '恢复推荐' : '换用推荐搭配'}
    </button>}
  </div>;
}

const roles = {
  pair: ['修改代码', '检查问题，不改文件'],
  compare: ['制作第一版', '制作第二版'],
  automatic: ['制作第一版', '制作第二版'],
};

export function TeamPickers({team, busy}: TeamProps) {
  const [a, b] = roles[team.mode];
  return <>
    <div className="worktree-grid agent-pair">
      <AgentPicker slot="A" label={team.mode === 'automatic' ? undefined : 'A · ' + a} selection={team.first} busy={busy}/>
      <AgentPicker slot="B" label={team.mode === 'automatic' ? undefined : 'B · ' + b} selection={team.second} busy={busy}/>
    </div>
    <ModelHint/>
  </>;
}

export function TeamModels({team, busy}: TeamProps) {
  const {first, second, recommended, allowed, mode} = team;
  return <section className="team-models" aria-label="助手分工和模型">
    <details>
      <summary>
        <span className="team-title">{!allowed ? '需要调整' : recommended ? '推荐搭配' : '当前搭配'}</span>
        {[first, second].map((selection, i) => <span key={i} className="team-member">
          <b>{i ? 'B' : 'A'}</b>
          <span><strong>{roles[mode][i]}</strong>
            <span>{modelLabel(selection)}{selection.agent && !selection.allowed && ' · 不可用'}</span>
          </span>
        </span>)}
        <span className="team-toggle">调整模型<Glyph name="down"/></span>
      </summary>
      <div className="team-options"><TeamPickers team={team} busy={busy}/></div>
    </details>
    <TeamAdvice team={team} busy={busy}/>
  </section>;
}
