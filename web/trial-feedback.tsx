import {useId} from 'react';
import {trialDetailLimit, type TrialNote, type TrialPersistence} from './trial-draft';
import './trial-feedback.css';

export {trialDetailLimit, type TrialNote};

const storageHints:Record<TrialPersistence,string> = {
  saved:'反馈已保存在当前标签页，刷新后还在。',
  restored:'已恢复当前标签页的试用反馈。',
  unavailable:'当前标签页无法保存或找回反馈，刷新后可能丢失。',
  'clear-failed':'没能清除当前标签页的反馈，刷新后可能再出现。',
  invalid:'当前标签页的旧反馈已损坏，已忽略。',
};

type Props = {
  slot:string;
  note?:TrialNote;
  persistence?:TrialPersistence;
  disabled:boolean;
  onChange:(note?:TrialNote) => void;
  onRepair?:() => void;
};

export function TrialFeedback({slot,note,persistence,disabled,onChange,onRepair}:Props) {
  const hint = useId();
  const warning = persistence === 'unavailable' || persistence === 'clear-failed' || persistence === 'invalid';
  const status = persistence ? storageHints[persistence] : '反馈只留在当前标签页，刷新后还能找回。';
  const issue = note?.outcome === 'issue';
  const ok = note?.outcome === 'ok';
  return <section className="trial-feedback" aria-label={'方案 ' + slot + ' 的试用反馈'}>
    <div className="trial-feedback-row">
      <strong>方案 {slot}，试过了吗？</strong>
      <button type="button" className="secondary" disabled={disabled} aria-pressed={ok}
        onClick={() => onChange({outcome:'ok'})}>用着正常</button>
      <button type="button" className="secondary" disabled={disabled} aria-pressed={issue}
        onClick={() => {if (!issue) onChange({outcome:'issue',detail:''});}}>发现问题</button>
      {(note || persistence === 'clear-failed' || persistence === 'invalid') && <button type="button" className="trial-clear" disabled={disabled}
        onClick={() => onChange()}>清除反馈</button>}
      <span id={hint} role="status" data-warning={warning || undefined}>{status}不会自动发给助手。</span>
    </div>
    {issue && <div className="trial-feedback-detail">
      <label>做了什么，哪里不对？<small>请勿填写密码或密钥。</small>
        <textarea rows={2} value={note.detail} disabled={disabled} maxLength={trialDetailLimit}
          aria-describedby={hint} placeholder="比如，点了清空筛选，列表里还是只有已完成的任务。"
          onChange={event => onChange({outcome:'issue',detail:event.target.value})}/>
      </label>
      <div className="trial-feedback-row">
        <span>{note.detail.length} / {trialDetailLimit} 字</span>
        {onRepair && <button type="button" className="primary"
          disabled={disabled || !note.detail.trim() || note.detail.length > trialDetailLimit}
          onClick={() => onRepair()}>准备修复</button>}
      </div>
    </div>}
  </section>;
}
