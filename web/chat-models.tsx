import type {AgentInfo, AgentSelection} from '../shared/agents';
import type {Slot} from './api';
import {chatModelState, effortName, type ChatModelPreferences} from './chat-model-preferences';
import type {ChatMode} from './chat-task';
import {Glyph} from './workspace-art';

type ChatModelsProps = {
  mode?: Exclude<ChatMode, 'auto'>;
  recommendedB?: AgentSelection;
  agent: AgentInfo;
  choices: ChatModelPreferences;
  active: Slot;
  busy: boolean;
  running: boolean;
  inCopy: boolean;
  select: (slot: Slot) => void;
  update: (slot: Slot, value?: AgentSelection) => void;
};

const roles = {
  discussion: {A:'分析', B:'补充'},
  pair: {A:'修改', B:'检查'},
  compare: {A:'方案一', B:'方案二'},
};

export function ChatModels({agent, choices, active, busy, running, inCopy, select, update, mode = 'solo', recommendedB}: ChatModelsProps) {
  return <div className="chat-models" role="group" aria-label="选择聊天助手、模型和思考强度">
    {(['A', 'B'] as const).map(slot => {
      const selected = mode !== 'solo' || slot === active;
      const disabled = busy || (selected && running);
      const recommended = slot === 'B' && recommendedB?.model ? recommendedB : undefined;
      const value = choices[slot] ?? recommended;
      const {models, option, model, effort, problem, missing, invalidEffort} = chatModelState(agent, value);
      const label = agent.name + ' ' + slot;
      const fallback = recommended?.model ?? agent.defaultModel?.model;
      const defaultBlocked = !!fallback && agent.unavailableModels?.includes(fallback);
      const title = problem || (!models.length ? '本机没有其他可选模型' :
        label + ' · ' + (model ?? '工作台默认') + '。手选的模型会用于下次提问和新建协作任务。');
      return <div className="chat-model-row" key={slot} data-active={selected} data-team={mode !== 'solo'}>
        {mode === 'solo' ? <button type="button" className="chat-recipient" aria-pressed={selected} disabled={busy || (inCopy && !selected)}
          title={selected ? '当前发给 ' + label : inCopy ? '这段对话只查看当前副本' : '切到 ' + label + ' 的独立对话，当前草稿会保留'}
          onClick={() => select(slot)}>{label}</button> :
          <span className="chat-member" title={label}><b>{slot}</b>{roles[mode][slot]}</span>}
        <label className="chat-model-field" data-invalid={!!problem && !invalidEffort}>
          <Glyph name="layers"/>
          <span>{model ?? '工作台默认'}{missing || (defaultBlocked && !value) ? ' · 不可用' : ''}</span>
          <Glyph name="down"/>
          <select aria-label={label + ' 模型'} title={title} disabled={disabled || (!models.length && !value)}
            value={missing ? 'missing:' : choices[slot]?.model ?? ''} onChange={event => {
              const next = models.find(item => item.model === event.target.value);
              if (!next) return update(slot);
              const keep = value?.reasoningEffort;
              update(slot, {agentId: agent.id, model: next.model,
                ...(keep && next.efforts.includes(keep) && {reasoningEffort: keep})});
            }}>
            <option value="" disabled={defaultBlocked}>{recommended ? '跟随推荐' : '跟随默认'}{fallback && ' · ' + fallback}{defaultBlocked && '（不可用）'}</option>
            {missing && <option value="missing:" disabled>{model}（不可用）</option>}
            {models.map(item => <option key={item.model} value={item.model}>{item.model}</option>)}
          </select>
        </label>
        <label className="chat-model-field chat-effort" data-invalid={invalidEffort}>
          <span>思考 · {effortName(effort)}{invalidEffort && '（不可用）'}</span>
          <Glyph name="down"/>
          <select aria-label={label + ' 思考强度'} disabled={disabled || missing || (!option?.efforts.length && !invalidEffort)}
            title={option?.efforts.length ? '调整 ' + label + ' 的思考强度' : '这个模型没有可选的思考强度'}
            value={invalidEffort ? 'invalid' : value?.reasoningEffort ?? ''}
            onChange={event => {
              if (option) update(slot, {agentId: agent.id, model: option.model, reasoningEffort: event.target.value || undefined});
            }}>
            <option value="">默认{!value && effort && ' · ' + effortName(effort)}</option>
            {invalidEffort && <option value="invalid" disabled>{effortName(effort)}（不可用）</option>}
            {option?.efforts.map(level => <option key={level} value={level}>{effortName(level)} · {level}</option>)}
          </select>
        </label>
      </div>;
    })}
  </div>;
}
