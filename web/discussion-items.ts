import type {RunEvent, Slot} from './api.ts';

export type DiscussionItem = {slot: Slot; text: string; target: 'goal' | 'acceptance'};
type Answer = Pick<RunEvent, 'kind' | 'slot' | 'text'>;
type Candidate = {item: DiscussionItem; priority: number; index: number};

const countLimit = 8;
const itemLimit = 420;
// 英文点号后的数字可能属于版本号或小数。粗体标记也要避开 **/src/** 之类的通配符。
const list = /^(?:[-*+•] +|\d{1,3}(?:\.(?!\d)|[、)）]) *)(?:\[[ xX]\] *)?/;
const goalHeading = /^(?:结论|实施方案|修改建议|建议|下一步|改动|需求|方案|recommendations?|next steps?)[:：]?$/i;
const negativeHeading = /^(?:不建议|不要|不应|禁止|不推荐|请勿|应避免|反例|避免|don't|avoid)/i;
const conditionHeading = /^(?:如果|只有|仅|除非|当|若|在.+时|if |only |unless )/i;
const checkHeading = /^(?:验收|检查|测试|验证|如何验证|怎么检查|验收标准|验收条件|检查要求|测试用例|验证步骤|检查项|tests?|verification|acceptance criteria)[:：]?$/i;
const check = /^(?:(?:建议|请|需要|回归|手动)?(?:验证|测试|核对|验收|检查|确认)|(?:test|check|verify|ensure)\b)/i;
const suggestion = /^(?:建议|结论|推荐|下一步|需要|应该|请|保留|不要|增加|新增|移除|支持|修复|改为|可以|优先|补充)/;
const progress = /^(?:(?:我(?:们)?(?:会|先|来|将|正在|打算|准备)(?:先|再)?|正在)(?:分析|查|检查|查看|看|梳理|阅读|读取|核对|验证|了解|确认)|稍等|请稍等|好的[。！]?$|I(?:'ll| will| am going to)\b)/i;
const credentials = /(?:密码|密钥|令牌|凭据|口令|私钥|api[ _-]?key|token|password|passwd|secret|authorization|credential|private[ _-]?key)["'\x60* ]*[:=：是为]|\b(?:bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{6,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,})|:\/\/[^/\s:]+:[^/\s]+@/i;

// 候选只来自已显示的回复。先给每位助手的建议和检查各留一个位置，再按优先级补齐。
function select(candidates: Candidate[]) {
  const ordered = candidates.sort((a,b) => b.priority - a.priority || a.index - b.index);
  const first = new Map<string, Candidate>();
  for (const candidate of ordered) {
    const key = candidate.item.slot + candidate.item.target;
    if (!first.has(key)) first.set(key, candidate);
  }
  const chosen = new Set(first.values());
  for (const candidate of ordered) {
    if (chosen.size === countLimit) break;
    chosen.add(candidate);
  }
  // 首屏只露出双方各一条，优先选建议和检查，同一优先级保留原先的发言顺序。
  return [...chosen].sort((a,b) => a.item.slot === b.item.slot
    ? b.priority - a.priority || a.index - b.index : a.item.slot === 'A' ? -1 : 1).map(candidate => candidate.item);
}

export function discussionItems(answers: readonly Answer[]): {items: DiscussionItem[]; omitted: boolean} {
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const reader = () => ({fence:'', privateKey:false, skipValue:false, remaining:128 * 1024});
  const readers = {A:reader(), B:reader()};
  let omitted = false;
  for (const {kind, slot, text} of answers) {
    if (kind !== 'assistant' || (slot !== 'A' && slot !== 'B')) continue;
    const state = readers[slot];
    // 超限后不再读取该助手后面的片段，避免把未读到的围栏或私钥结尾当作普通文字。
    state.remaining -= text.length;
    if (state.remaining < 0) { omitted = true; continue; }
    let section: DiscussionItem['target'] | 'excluded' | undefined;
    let condition = '';
    for (const raw of text.split(/\r\n?|\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (/-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----/i.test(line)) state.privateKey = true;
      if (state.privateKey) {
        if (/-----END [A-Z0-9 ]{0,48}PRIVATE KEY-----/i.test(line)) state.privateKey = false;
        omitted = true;
        continue;
      }
      const unquoted = line.replace(/^> */, '');
      const marker = /^(\x60{3,}|~{3,})/.exec(unquoted)?.[1];
      if (marker || state.fence) {
        if (!state.fence) state.fence = marker!;
        else if (marker?.startsWith(state.fence) && marker === unquoted) state.fence = '';
        state.skipValue = false;
        omitted = true;
        continue;
      }
      if (state.skipValue || credentials.test(line)) {
        state.skipValue = /[:=：是为][* ]*$/.test(line);
        omitted = true;
        continue;
      }
      if (line.length > itemLimit || /^(?: {4}|\t)/.test(raw) || /[\p{Cf}\p{Cc}]/u.test(line)) {
        omitted = true;
        continue;
      }
      const heading = /^#{1,6}\s+/.test(line);
      const body = line.replace(/^#{1,6}\s+/, '').replace(list, '').replace(/\*\*([^*\\/]+)\*\*/g, '$1').trim();
      if (!body || /^[-*_]{3,}$/.test(body)) continue;
      if (checkHeading.test(body)) { section = 'acceptance'; condition = ''; continue; }
      if (goalHeading.test(body)) { section = 'goal'; condition = ''; continue; }
      // 不能把「不建议的做法」下面的操作拆成肯定句。
      if (heading) { section = undefined; condition = ''; }
      if (heading || /[:：]$/.test(body)) {
        if (negativeHeading.test(body)) section = 'excluded';
        if (conditionHeading.test(body)) { condition = body; continue; }
      }
      if (section === 'excluded' || /^[>|]/.test(body)) { omitted = true; continue; }
      if (progress.test(body)) continue;
      // 加入表单后按行识别重复建议，条件和它所限制的操作要在同一行。
      const excerpt = condition ? condition + ' ' + body : body;
      if (excerpt.length > itemLimit) { omitted = true; continue; }
      const key = excerpt.replace(/\s+/g,' ').replace(/[。.]$/, '');
      if (seen.has(key)) continue;
      seen.add(key);
      const target = section === 'acceptance' || check.test(body) ? 'acceptance' : 'goal';
      const priority = section || target === 'acceptance' || suggestion.test(body) ? 2 : list.test(line) ? 1 : 0;
      candidates.push({item:{slot, text:excerpt, target}, priority, index:candidates.length});
    }
  }
  return {items:select(candidates), omitted:omitted || candidates.length > countLimit};
}
