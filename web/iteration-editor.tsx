import { useId, useRef, useState } from 'react';
import type { AgentSelection } from '../shared/agents';
import { AgentPicker, ModelHint, modelLabel, useAssignment } from './agents';
import { appendRequest, locationLine, prepareRequest, readDraft, readTarget, requestLimit, saveDraft, saveTarget } from './iteration-draft';
import type { PickTarget } from './pick-target';
import { Glyph } from './workspace-art';
import './iteration-editor.css';

const suggestions = [
  ['深色配色', '把页面换成深色配色，保留现有布局，让文字和按钮在深色背景上清晰可见。'],
  ['放大按钮', '放大主要操作按钮，增加按钮之间的间距，让鼠标点击更准确。'],
  ['精简首屏', '把最常用的操作放在电脑首屏，精简重复文案，保留已有功能。'],
] as const;

export function useIterationDraft(key: string) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [targets, setTargets] = useState<Record<string, PickTarget | null>>({});
  const [overflow, setOverflow] = useState('');
  const text = drafts[key] ?? readDraft(key);
  const target = Object.hasOwn(targets, key) ? targets[key] ?? undefined : readTarget(key);
  function select(value?: PickTarget) {
    setTargets(old => ({...old, [key]: value ?? null}));
    saveTarget(key, value);
  }
  function change(value: string) {
    setOverflow('');
    setDrafts(old => ({...old, [key]: value}));
    saveDraft(key, value);
  }
  function focus() {
    const field = input.current;
    if (!field || field.disabled) return;
    // 从版本记录复用要求、点选或从试用区跳回时，先展开修改面板。
    const panel = field.closest('details');
    if (panel) panel.open = true;
    field.focus({preventScroll: true});
    field.scrollIntoView({block: 'center'});
  }
  function append(addition: string) {
    const next = appendRequest(text, addition);
    if (next === undefined) setOverflow(key);
    else change(next);
    // 等 React 把新文本写回 textarea 后再定位，避免长要求只显示开头。
    requestAnimationFrame(() => {
      const field = input.current;
      if (!field || field.disabled) return;
      focus();
      if (next === undefined) return;
      field.setSelectionRange(field.value.length, field.value.length);
      field.scrollTop = field.scrollHeight;
    });
  }
  return {input, text, change, append, focus, target, select, tooLong: overflow === key};
}

type Props = {
  name: string;
  draft: ReturnType<typeof useIterationDraft>;
  locked: boolean;
  starting: boolean;
  onPick: () => void;
  onGenerate: (request: string, assignment: AgentSelection) => void;
};

export function IterationEditor({name, draft, locked, starting, onPick, onGenerate}: Props) {
  const selection = useAssignment();
  const fieldId = useId();
  const consent = useId();
  const {target} = draft;
  const request = prepareRequest(draft.text, target);
  const length = target ? locationLine(target).length + 1 + draft.text.trim().length : draft.text.length;
  const ready = !locked && selection.allowed && !!request && length <= requestLimit;
  return <section className="iteration-editor" aria-label={'继续优化 · ' + name}>
    <div className="edit-sheet">
      <div className="edit-label">
        <Glyph name="new"/><label htmlFor={fieldId}>你想改什么？</label>
        <span>基于{name}</span>
        <small>{length} / {requestLimit}</small>
      </div>
      {target && <div className="edit-target" role="group" aria-label="本次修改位置">
        <details key={locationLine(target)}>
          <summary>电脑 · {target.kind}{target.label && '「' + target.label + '」'}</summary>
          <p>随要求发送的定位信息</p><code>{locationLine(target)}</code>
        </details>
        <button type="button" disabled={locked} aria-label="移除点选位置" title="移除点选位置"
          onClick={() => { draft.select(); draft.focus(); }}><Glyph name="close"/></button>
      </div>}
      <textarea id={fieldId} ref={draft.input} maxLength={requestLimit} rows={2} disabled={locked}
        aria-describedby={consent} value={draft.text} onChange={e => draft.change(e.target.value)}
        placeholder={target ? '想怎么改这个' + target.kind + '？例如，放大一点，保留原来的颜色。' :
          '例如，把配色换成深色，按钮再大一点，其他功能不变。'}/>
      <div className="edit-prompts" role="group" aria-label="追加修改要求">
        <button type="button" className="edit-pick" aria-haspopup="dialog" disabled={locked} onClick={onPick}>
          <Glyph name="pick"/>{target ? '重新点选' : '点选修改'}
        </button>
        {suggestions.map(([title, addition]) => <button key={title} type="button" disabled={locked}
          title={addition} onClick={() => draft.append(addition)}><Glyph name="plus"/>{title}</button>)}
      </div>
      {draft.tooLong && <p className="warning" role="alert">追加后会超过 {requestLimit} 字，已保留原文。请精简后再追加。</p>}
      {length > requestLimit && <p className="warning" role="alert">含定位信息已超出 {length - requestLimit} 字，请精简文字或移除点选位置。</p>}
      <details className="edit-model">
        <summary><Glyph name="layers"/><span>调整模型</span><strong>{modelLabel(selection)}</strong><Glyph name="down"/></summary>
        <AgentPicker slot="优化" selection={selection} busy={locked}/><ModelHint/>
      </details>
    </div>
    {!selection.allowed && <p className="warning" role="alert">请在「调整模型」里选择支持写入和停止的模型。</p>}
    <div className="edit-confirm">
      <div id={consent}>
        <p>向所选模型发送任务目标、检查标准、{name}的预览源码和修改要求，使用一次账号配额。</p>
        <p>在独立工作区生成新版并在本机检查交互。保留原版，由你决定是否采纳。</p>
        {target && <p>点选只附上设备、元素类型和结构路径。展开上方位置可查看。</p>}
        {request && <p>只发送本次要求，不附带历史对话或截图。请勿填写敏感信息。</p>}
      </div>
      <button type="button" className="primary" disabled={!ready} aria-describedby={consent}
        onClick={() => { if (ready) onGenerate(request, selection.value); }}>
        {starting ? '正在启动…' : '确认生成优化版'}<Glyph name="arrow"/>
      </button>
    </div>
  </section>;
}
