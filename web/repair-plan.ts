import type {LocalReport} from '../shared/local-checks.ts'
import type {PairReview} from '../shared/pair.ts'
import {reviewRepair, validLocalReport} from './result-verdict.ts'
import {manualLimits} from './manual-task.ts'

export type RepairItem = {source:'我的试用'|'本机检查'|'项目补测'|'B 的意见'; text:string; count:number}
export type RepairEdit = {excluded:number[]; custom?:string}
export const feedbackLimit = 2000

// 对齐 continue-result 的拼接方式。只计算本轮剩余空间，原要求与交接不用再复制到草稿。
export function remainingFeedback(task:{goal:string; handoffs:{target:string; text:string}[]}) {
  const note = task.handoffs.findLast(item => item.target === 'both')?.text
  const prefix = [task.goal, note, '在上一版的基础上接着改，保留其他功能。这次的要求是\n'].filter(Boolean).join('\n\n')
  return Math.max(0, Math.min(feedbackLimit, manualLimits.goal - prefix.length))
}

export function repairItems(report?:LocalReport, extra:string[] = [], findings:PairReview['findings'] = [], trialDetail?:string) {
  const items:RepairItem[] = []
  // 只接收本人写下的现象，AI 的风险猜测和试用建议都不属于已发现的问题。
  const detail = trialDetail?.trim()
  if (detail) items.push({source:'我的试用',text:detail,count:1})
  // 同一检查可能在多个文件上报出同样的问题。按文字合并，不把文件名或脚本输出写进新任务。
  const groups = new Map<string, RepairItem>()
  if (report && validLocalReport(report,report.slot,report.snapshotHash)) {
    for (const item of report.checks) {
      if (item.status !== 'fail') continue
      const text = item.label + '。' + item.detail + (item.fix ? ' ' + item.fix : '')
      const key = JSON.stringify([item.id,text])
      const group = groups.get(key)
      if (group) group.count++
      else groups.set(key,{source:'本机检查',text,count:1})
    }
  }
  items.push(...groups.values())
  for (const text of extra) {
    if (text === reviewRepair && findings.length) continue
    items.push({source:text === reviewRepair ? 'B 的意见' : '项目补测',text,count:1})
  }
  for (const item of findings) {
    items.push({source:'B 的意见',text:'B 提醒，' + item.problem + ' ' + item.fix,count:1})
  }
  return items
}

export function composeRepair(items:RepairItem[], excluded:number[] = []) {
  const omit = new Set(excluded)
  const chosen = items.filter((_,i) => !omit.has(i))
  if (!chosen.length) return ''
  const lines = chosen.map(({text,count},i) => (i+1) + '. ' + text +
    (count > 1 ? ' 同类问题共 ' + count + ' 处，请逐处核对。' : ''))
  return ['请先复现下面的问题，修好后再逐项检查。保留原来的业务逻辑和其他功能。', ...lines,
    '最后逐条说明哪些已修好、哪些仍有问题、哪些没有测到。'].join('\n')
}

// 选项按当前列表编号。报告或清单变化后，旧的勾选和手改文字均不能直接用于新问题。
export function editIdentity(version:string, items:RepairItem[]) {
  return JSON.stringify([version,items])
}

export function repairContent(items:RepairItem[], edit:RepairEdit, limit:number) {
  const generated = composeRepair(items,edit.excluded)
  const text = edit.custom ?? generated
  const length = text.trim().length
  const excess = Math.max(0,length - limit)
  return {generated,text,length,excess,ready:length > 0 && !excess}
}

// 手改文字可能完全替换原清单。标题不引用已取消的问题，也不摘录用户写下的内容。
export function repairTitle(slot:string, items:RepairItem[], edit:RepairEdit) {
  const base = '修复 · 方案 ' + slot
  if (edit.custom !== undefined) return base + ' 的问题'
  const excluded = new Set(edit.excluded)
  const chosen = items.filter((_,i) => !excluded.has(i))
  const first = chosen[0]
  if (!first) return base + ' 的问题'
  const subject = first.source === '本机检查' ? first.text.split('。',1)[0].slice(0,60) : first.source
  return base + ' · ' + subject + (chosen.length > 1 ? '等 ' + chosen.length + ' 条' : '')
}
