import {useId} from 'react';
import {feedbackLimit, repairContent, type RepairEdit, type RepairItem} from './repair-plan';
import './repair-editor.css';

type Props = {
  stale?:boolean; syncing?:boolean;
  retry?:{temporary:boolean}; lookupFailed?:boolean;
  slot:string; applied:boolean; items:RepairItem[]; edit:RepairEdit; limit:number;
  busy:boolean; pending:boolean; change:(edit:RepairEdit) => void; save:() => void; close:() => void;
};

export function RepairEditor({slot,applied,items,edit,limit,busy,pending,stale,syncing,retry,lookupFailed,change,save,close}: Props) {
  const info = useId();
  const {generated,text,length,excess,ready} = repairContent(items,edit,limit);
  const manual = edit.custom !== undefined;
  const excluded = new Set(edit.excluded);
  const chosen = items.length - excluded.size;
  const repair = items.length > 0;
  function toggle(i:number) {
    if (excluded.has(i)) excluded.delete(i);
    else excluded.add(i);
    change({excluded:[...excluded]});
  }
  return <div className="result-edit">
    {repair && <fieldset className="repair-picks" disabled={busy || manual}>
      <legend>{applied ? '原项目要修哪些问题？' : '方案 ' + slot + ' 要修哪些问题？'}</legend>
      <p>{manual ? '已改用你编辑的文字，以输入框为准。' :
        '已选 ' + chosen + ' / ' + items.length + ' 条。暂时不想修的可以取消勾选。'}</p>
      <div>{items.map((item,i) => <label key={i}>
        <input type="checkbox" checked={!excluded.has(i)} onChange={() => toggle(i)}/>
        <span className="repair-source">{item.source}</span>
        <span>{item.text}{item.count > 1 && <strong>（同类问题共 {item.count} 处）</strong>}</span>
      </label>)}</div>
    </fieldset>}
    <label>{repair ? '交给助手的修复要求' : applied ? '用起来哪里不对？' : '方案 ' + slot + ' 还想改哪里？'}
      <textarea autoFocus={!repair} disabled={busy} value={text} aria-describedby={info}
        onChange={e => change({excluded:edit.excluded,custom:e.target.value === generated ? undefined : e.target.value})}
        placeholder={repair ? '勾选上面的问题，或直接写下修改要求。' : applied ? '比如，点了清空筛选，列表还是空的。'
          : '比如，常用筛选放在左边，再加一个「清空筛选」按钮。'}
        rows={repair ? 5 : 3}/>
    </label>
    <div className="repair-length" id={info}>
      <span>{length} / {limit} 字{limit < feedbackLimit && '（已为上次的要求留出空间）'}</span>
      {repair && manual && <button type="button" disabled={busy} onClick={() => change({excluded:edit.excluded})}>
        放弃手改，按勾选重新填写
      </button>}
    </div>
    {!limit ? <p className="warning" role="alert">原来的要求已经占满字数，无法再追加。可以回到「修改项目」新建任务。</p>
      : excess > 0 && <p className="warning" role="alert">全文已保留，请精简 {excess} 个字{repair && !manual && '，或少选几条'}。</p>}
    <p>{applied ? '先用原项目现在的内容复查上次的问题，保留后来提交的改动。等你确认开始，助手才会在新副本里修复。'
      : '先保存要求。等你确认开始，A 才会在新副本里接着改，B 负责检查。原项目和这一版都会保留。'}</p>
    {stale && <p className="warning" role="alert">暂时无法确认这版还是最新的。请先复制你写的要求，再点「取消」查看最新记录。</p>}
    {lookupFailed && !stale && <p className="warning" role="alert">无法核对上次的请求。请先复制要求，重新打开工作台后再试。</p>}
    {retry && !stale && !pending && <p className="warning" role="alert">
      上次没有收到确认。已保存就打开原任务，未保存会按原要求新建一次。不会启动助手。
      {retry.temporary && '浏览器无法保存编号，刷新后请先到「任务列表」核对。'}
    </p>}
    <div className="result-buttons">
      <button type="button" className="primary" disabled={busy || !ready || stale || syncing || lookupFailed} onClick={save}>
        {pending ? '正在核对文件…' : retry ? '核对并继续' : repair || applied ? '新建修复任务' : '新建修改任务'}</button>
      <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
    </div>
  </div>;
}
