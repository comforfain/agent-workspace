import {useEffect, useState} from 'react';
import type {ProjectTrialTarget} from '../shared/project-trial';
import {editIdentity, feedbackLimit, repairContent, repairTitle, type RepairEdit, type RepairItem} from './repair-plan';
import {createRepair, repairRequestKey, repairFingerprint, pendingRepair, type RepairRequest} from './repair-request';

// 接着改要保留上次的要求和交接。采用后新建修复任务有独立的反馈额度。
export function resultEditing(remaining:number, applied:boolean, hasIssues:boolean) {
  const limit = applied ? feedbackLimit : remaining;
  const canEdit = limit > 0;
  return {limit, canEdit, draft:canEdit && hasIssues,
    notice:canEdit ? undefined : '这条任务的要求已占满字数，无法再追加。要继续修改，请点「修改项目」新建任务。'};
}

type Draft = {identity:string; value:RepairEdit};
type Options = {
  taskId:string; projectId?:string; choice?:string; target?:ProjectTrialTarget; version:string;
  items:RepairItem[]; remaining:number; applied:boolean; mergeCommit?:string|null;
};

// 输入内容只跟随同一版本的同一份问题清单。已采用的版本还要带上原来的提交。
export function repairFields(options:Options, writing:boolean, edited?:Draft) {
  const {taskId,projectId,choice,target,version,items,remaining,applied,mergeCommit} = options;
  const identity = editIdentity(version,items);
  const selection = edited?.identity === identity ? edited.value : {excluded:[]};
  const policy = resultEditing(remaining,applied,items.length > 0);
  // 已采用后也允许用户反馈实际使用中发现的新问题。
  const canRepair = applied ? !!(projectId && choice && target && mergeCommit) : policy.draft;
  const content = writing ? repairContent(items,selection,policy.limit) : undefined;
  const request:RepairRequest | undefined = content?.ready && choice && target && (!applied || canRepair)
    ? {taskId,projectId,slot:choice,target,feedback:content.text,
      applied:applied && mergeCommit ? {mergeCommit,title:repairTitle(choice,items,selection)} : undefined}
    : undefined;
  return {...policy, identity, selection, canRepair, request};
}

export function useRepairDraft(options:Options, clearError:() => void) {
  const [writing, write] = useState(false);
  const [edited, edit] = useState<Draft>();
  const [repairLookup, setRepairLookup] = useState<{signature:string; key?:string}>();
  const {identity,selection,limit,canEdit,canRepair,draft,notice,request:repairRequest} = repairFields(options,writing,edited);
  const signature = repairRequest && repairRequestKey(repairRequest);
  // 编辑和刷新时只读核对。旧内容的摘要不能解锁当前表单，也不能触发提交。
  useEffect(() => {
    if (!signature) { setRepairLookup(undefined); return; }
    let current = true;
    void repairFingerprint(signature).then(
      key => { if (current) setRepairLookup({signature,key}); },
      () => { if (current) setRepairLookup({signature}); },
    );
    return () => { current = false; };
  }, [signature]);
  const lookup = repairLookup?.signature === signature ? repairLookup : undefined;
  const retry = lookup?.key ? pendingRepair(lookup.key) : undefined;

  function startEditing() {
    if (!canEdit) return;
    write(true);
    clearError();
  }
  function change(value:RepairEdit) {
    edit({identity,value});
    clearError();
  }
  async function submit() {
    if (repairRequest && lookup?.key) return createRepair(repairRequest,retry?.requestId);
  }
  return {
    writing, canEdit, canRepair, draft, notice, startEditing, submit,
    unsaved:writing || !!edited, lookingUp:!!repairRequest && !lookup,
    editor:{items:options.items, applied:options.applied, edit:selection, limit, retry, change,
      lookupFailed:!!lookup && !lookup.key},
    // 取消后仍能打开原草稿。切换方案或收到采用记录时才清除。
    close:() => { write(false); clearError(); },
    reset:() => edit(undefined),
  };
}
