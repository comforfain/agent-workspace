import { useId, useState } from 'react';
import type { Advice } from '../shared/advice';
import type { AgentSelection } from '../shared/agents';
import type { PreviewReviews } from '../shared/preview';
import { AgentPicker, modelLabel, ModelHint, useAssignment } from './agents';
import './automatic-start.css';

type WebFusionRequest = {
  competitionId: string; expectedVersion: string; assignment: AgentSelection;
  confirmWrite: true; confirmCheck: true; notes?: string; reviews?: PreviewReviews;
};

export type WebFusionAction = {
  starting: boolean; startError: string; onStart: (request: WebFusionRequest) => void;
};

function Reference({name, advice}: {name: string; advice: Advice}) {
  return <details>
    <summary>{name} · {advice.choice ? '推荐 ' + advice.choice : '两版各有所长'}</summary>
    <p>{advice.reason}</p>
    <p>还要留意　{advice.caution}</p>
    <small>{advice.model || '默认模型'}</small>
  </details>;
}

export function WebFusion({competitionId, version, reviews, disabled, starting, startError, onStart}: WebFusionAction & {
  competitionId: string; version: string; reviews: PreviewReviews; disabled: boolean;
}) {
  const selection = useAssignment();
  const [notes, setNotes] = useState('');
  const consentId = useId();
  const {code, visual} = reviews;
  const ready = selection.allowed && !disabled && !starting && notes.length <= 2000;
  function start() {
    if (!ready) return;
    onStart({competitionId, expectedVersion: version, assignment: selection.value,
      confirmWrite: true, confirmCheck: true, notes: notes.trim() || undefined,
      reviews: code || visual ? reviews : undefined});
  }
  return <details className="decision-brief web-fusion">
    <summary>把两版的优点融成方案 C <span>可补充要求，确认后再生成</span></summary>
    <div className="task-form fusion-form advice-confirm">
      <div className="fusion-references">
        <p>AI 会对照 A、B 的代码和本机交互检查，{code || visual ? '参考以下建议。' : '直接生成第三版，无需先做点评。'}</p>
        {code && <Reference name="代码" advice={code}/>}
      {visual && <Reference name={visual.size === 'desktop' ? '电脑首屏' : '历史首屏'} advice={visual}/>}
      </div>
      <label>你还想保留或改进什么？（选填）
        <textarea rows={2} maxLength={2000} value={notes} disabled={starting}
          placeholder="例如，保留 A 的布局，用 B 的表单，再把按钮做大一些。"
          onChange={event => setNotes(event.target.value)}/>
      </label>
      <details className="automatic-models">
        <summary><span>调整模型</span><span>C · {modelLabel(selection)}</span></summary>
        <AgentPicker slot="C" selection={selection} busy={starting}/>
        <ModelHint/>
      </details>
      {!selection.allowed && <p className="warning" role="alert">请在「调整模型」里选择支持写入和停止的可用模型。</p>}
      <div className="automatic-consent">
        <div id={consentId}>
          <p>使用一次账号配额，向所选模型发送任务目标、检查标准、两版预览源码、交互检查摘要{(code || visual) && '、以上点评文字'}和补充要求。不发送截图，请留意敏感信息。</p>
          <p>在独立工作区写入 C，随后在本机复查三版。每个任务只能融合一次，不会自动合并或修改原项目。</p>
        </div>
        <button type="button" className="primary" aria-describedby={consentId} disabled={!ready} onClick={start}>
          {starting ? '正在启动…' : '确认生成方案 C'}
        </button>
      </div>
      {startError && <p className="warning" role="alert">{startError}</p>}
    </div>
  </details>;
}
