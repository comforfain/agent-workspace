import {useId, useState} from 'react';
import type {DiscussionItem} from './discussion-items';
import {manualLimits} from './manual-task';
import {Glyph} from './workspace-art';
import './discussion-picks.css';

type Field = DiscussionItem['target'];
type Edits = {original: string; additions: string[]};
type Edit = {kind: 'add' | 'undo'; value: string; edits: Edits} | {kind: 'limit' | 'existing'};
type Props = {
  items: readonly DiscussionItem[]; omitted: boolean; disabled: boolean;
  goal: string; acceptance: string; onGoal: (value: string) => void; onAcceptance: (value: string) => void;
};
const labels = {goal: '需求', acceptance: '检查要求'};
const fields = ['goal', 'acceptance'] as const;
const append = (value: string, line: string) => value + (value && !value.endsWith('\n') ? '\n' : '') + line;
const lineKey = (line: string) => line.trim().replace(/^(?:[-*+•] +|\d{1,3}(?:\.(?!\d)|[、)）]) *)/, '').replace(/\s+/g, ' ').replace(/[。.]$/, '');

// 只撤销本页自己追加的文字。只要用户手改过这一栏，就把当前全文作为新的起点。
export function pickEdit(field: Field, current: string, text: string, last?: Edits): Edit {
  const saved = last && last.additions.reduce(append, last.original) === current ? last : undefined;
  if (saved?.additions.includes(text)) {
    const edits = {...saved, additions:saved.additions.filter(item => item !== text)};
    return {kind:'undo', value:edits.additions.reduce(append, edits.original), edits};
  }
  // 只比较完整的建议行，避免把「不要清空」错当成已经选择「清空」。
  const key = lineKey(text);
  if (current.split('\n').some(line => lineKey(line) === key)) return {kind:'existing'};
  const value = append(current, text);
  if (value.length > manualLimits[field]) return {kind:'limit'};
  const edits = {original:saved?.original ?? current, additions:[...(saved?.additions ?? []), text]};
  return {kind:'add', value, edits};
}

type RowProps = {
  item: DiscussionItem; disabled: boolean; actions: Record<Field, Edit>;
  change: (field: Field, action: Edit) => void;
};

function PickRow({item, actions, disabled, change}: RowProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const long = item.text.length > 72;
  const undo = fields.find(field => actions[field].kind === 'undo');
  const used = undo ?? fields.find(field => actions[field].kind === 'existing');
  const tooLong = fields.filter(field => actions[field].kind === 'limit');
  return <li data-expanded={long && open}>
    <span className="pick-source" data-slot={item.slot}>{item.slot === 'A' ? 'A 分析' : 'B 补充'}</span>
    <div id={id} className="pick-copy" dir="auto">
      {long && !open ? Array.from(item.text).slice(0, 42).join('') + '…' : item.text}
      {long && <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起' : '查看全文'}</button>}
    </div>
    {(!long || open) && <div className="pick-actions" role="group" aria-describedby={id}>
      {used ? <>
        <span><Glyph name="check"/>{undo ? '已加入' + labels[used] : labels[used] + '中已有'}</span>
        {undo && <button type="button" disabled={disabled} onClick={() => change(undo, actions[undo])}>撤销</button>}
      </> : fields.map(field => <button type="button" key={field} data-preferred={item.target === field}
        disabled={disabled || actions[field].kind === 'limit'} onClick={() => change(field, actions[field])}>
        加入{labels[field]}
      </button>)}
    </div>}
    {!used && (!long || open) && !!tooLong.length && <small>
      加入后{tooLong.map(field => labels[field]).join('和')}会超出字数限制，请先精简。
    </small>}
  </li>;
}

export function DiscussionPicks(props: Props) {
  const {items, omitted, disabled} = props;
  const id = useId();
  const [all, setAll] = useState(false);
  const [edits, setEdits] = useState<Partial<Record<Field, Edits>>>({});
  if (!items.length) return <p className="quiet" role="status">没有可直接加入的建议。可以根据原问题写下想改的内容，原对话里仍能看到两人的回答。</p>;
  const rows = items.map(item => ({
    item, actions:{
      goal:pickEdit('goal', props.goal, item.text, edits.goal),
      acceptance:pickEdit('acceptance', props.acceptance, item.text, edits.acceptance),
    },
  }));
  // 先露出两位助手各一条，避免其中一人的长回答挤掉另一人的建议。
  const second = rows.find(row => row.item.slot !== rows[0].item.slot) ?? rows[1];
  const visible = rows.length <= 2 ? rows : [rows[0], second, ...(all ? rows.slice(1).filter(row => row !== second) : [])];
  const count = rows.filter(row => fields.some(field => ['existing','undo'].includes(row.actions[field].kind))).length;
  function change(field: Field, action: Edit) {
    if (disabled || !('value' in action)) return;
    setEdits(previous => ({...previous, [field]:action.edits}));
    (field === 'goal' ? props.onGoal : props.onAcceptance)(action.value);
  }
  return <section className="discussion-picks" aria-label="选用讨论建议">
    <header>
      <strong><Glyph name="discussion"/>选用讨论建议</strong>
      <span role="status">草稿中已有 {count} / {rows.length} 条</span>
      {rows.length > 2 && <button type="button" aria-controls={id} aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? '收起建议' : '展开其余 ' + (rows.length-2) + ' 条'}<Glyph name="down"/>
      </button>}
    </header>
    <ul id={id}>{visible.map(({item, actions}) =>
      <PickRow key={item.slot+item.text} item={item} actions={actions} disabled={disabled} change={change}/>)}</ul>
    {omitted && <p>部分内容未列出，可回到原对话查看。</p>}
  </section>;
}
