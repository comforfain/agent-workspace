import {requestOnly} from './manual-task.ts';

// 分工和检查共用同一份判断依据，不改写实际发送的需求。英文单词内的撇号不算引号。
export function goalText(goal: string): string {
  return requestOnly(goal).normalize('NFKC')
    .replace(/\x60{3}[^]*?(?:\x60{3}|$)|~{3}[^]*?(?:~{3}|$)/g, ' ')
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(/“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|(?<![a-zA-Z0-9])'[^']*(?:'|$)|\x60[^\x60]*(?:\x60|$)/g, '…')
    .replace(/(?:例如|比如|示例(?!数据|项目)|举例|反例|代码片段)[^。!?\r\n]*/g, '');
}
