import {goalText} from './goal-text.ts';

type Advice = {mode: 'solo' | 'pair' | 'compare'; reason: string};

// “单人记账”描述功能。“单人修改”以及单独写的“单人”才是在指定分工。
const solo = /(?:单人|[一1]个?人)\s*(?:来|就|做|改|完成(?!的)|修改|处理|负责|实现|执行|开发|修复|调整|重构|优化|$)|只(?:用|让|要|需(?:要)?)\s*(?:助手\s*)?a(?![a-z])|[一1][个位]助手|\b(?:one|single) agent\b/i;
const review = /双人(?:协作|复核|审查|检查)|(?:另[一1]个?人|另一位助手|\bb)\s*(?:来|帮忙|负责|做)?(?:检查|复核|审查|审核|复查|把关)|交叉审查|\b(?:peer|independent) review\b/i;
const oneReviewer = /(?:单人|(?<!另)[一1]个?人)\s*(?:来|帮忙|负责|做)?(?:检查|复核|审查|审核|复查|把关)/;
const oneWriter = /(?:[一1]个?人|\ba)\s*(?:来|帮忙|负责)?(?:做(?:修改|实现|开发|设计|$)|改|修改|开发|实现|写|设计|修复)/i;
const independent = /(?:各自?|分别|两人独立)\s*(?:做|写|改|实现|设计|给|出|完成)\s*[一1][个套]?(?:版本?|方案)|并行(?:竞赛|竞技)(?!游戏)/;
const createVariants = /(?:做|出|生成|设计|实现|给我|提供|想看|想要|用)(?:出|成|一下|独立)?\s*(?:a\/b\s*)?[两二2多](?:套(?:首页|主页|网页|页面)|[个套种]?(?:不同|独立|备选)?的?\s*(?:风格|设计|视觉方案|界面|布局|方案|版本?|实现|ui\b))/i;
const englishVariants = /\b(?:create|make|build|design|give me) (?:two|2|multiple) (?:(?:alternative|different|independent) )?(?:designs|versions|implementations|layouts)\b/i;
const denial = /(?:不要|不必|不想|不希望|不需要|不是|不用|无需|别|避免|禁止|请勿|不)(?:\s*(?:再|让|用|请|安排|采用|启用|使用|选择|做|给我?|两[个位]?(?:人|助手)|他们|助手|进行|[ab]\s*[和与及、/&+]\s*(?:助手\s*)?[ab]))*\s*$|\b(?:not|no|don['’]t|without)\s*$/i;

// 只看分工措辞前的否定，不能让句尾的“不要改逻辑”取消前面明确提出的要求。
function requested(parts: string[], pattern: RegExp) {
  return parts.some(part => {
    const start = part.search(pattern);
    return start !== -1 && !denial.test(part.slice(0, start));
  });
}

const preserve = /^(?:保留|保持|不(?:要)?(?:改动?|改变|修改))(?:原有|原来|现有|其他)?的?(?:业务)?(?:逻辑|功能)(?:不变)?$/;
// 只排除整句明确拒绝的附加项，保留“不要单人修改”和同句包含其他工作等情况。
const excluded = /^(?:先|暂时)?(?:不(?:需要|用|必|要)?|别|无需|请勿)(?:再)?(?:增加|新增|添加|加|实现|支持|做)?(?:筛选|搜索|排序|过滤条件|两版)(?:[、和及](?:筛选|搜索|排序|过滤条件))*(?:功能)?$/;
const declinedContest = /^(?:先|请|暂时)?(?:不(?:需要|用|必|要|想|希望)?|别|无需|请勿)(?:再)?(?:用|启用|使用|安排|选择|采用|进行)?并行(?:竞技|竞赛)(?:模式)?(?:了)?$/;
const cosmetic = /标题|文案|文字(?!识别|转语音|处理|解析)|错别字|笔误|拼写|标点|字号|字体|颜色|配色|间距|边距|圆角|行高|[红橙黄绿青蓝紫黑白灰]色|\b(?:typo|wording|title|font|color|spacing|padding)\b/i;
const change = /改|调整|修正|修复|纠正|更换|替换|调大|调小|\b(?:fix|change|adjust|update|correct)\b/i;
const broader = /和|以及|并|同时|还要|、|所有|全部|全站|批量|两个|多个|重构|重写|重新设计|新增|增加|添加|删除|实现|功能|逻辑|代码|交互|点击|失败|报错|权限|数据|接口|安全|\b(?:and|also|logic|api|auth|bug|error)\b/i;

// 仅根据需求原文给出初选。建议不决定执行权限，也不需要把需求发给模型。
export function methodAdvice(goal: string): Advice {
  const parts = goalText(goal)
    .split(/[,。;!\n]+|\.\s+/).map(value => value.trim()).filter(Boolean);
  const compare: Advice = {mode: 'compare', reason: '你想看不同做法。两人各做一版，方便你对比后再选。'};
  if (requested(parts, independent)) return compare;
  // “一人检查”本身没有第二个角色，“一人修改，一人检查”才需要两位助手。
  const checkAlone = requested(parts, oneReviewer);
  if (requested(parts, review) || (checkAlone && requested(parts, oneWriter))) {
    return {mode: 'pair', reason: '你提到了复核。让一位助手动手，另一位专门检查。'};
  }
  const wantsSolo = checkAlone || requested(parts, solo);
  if (!wantsSolo && (requested(parts, createVariants) || requested(parts, englishVariants))) return compare;
  if (wantsSolo || parts.some(part => review.test(part))) {
    return {mode: 'solo', reason: '按你的要求，只安排一位助手修改。'};
  }
  const changes = parts.filter(part => !preserve.test(part) && !excluded.test(part) && !declinedContest.test(part));
  const [item] = changes;
  if (changes.length === 1 && item.length <= 96 && change.test(item) && cosmetic.test(item)
      && !broader.test(item) && !solo.test(item)) {
    return {mode: 'solo', reason: '看起来只要改一处文字或样式，一位助手就能先做。'};
  }
  if (parts.some(part => /筛选|搜索|排序|登录|权限|支付|数据|接口|业务逻辑|重构/.test(part))) {
    return {mode: 'pair', reason: '这次可能影响已有功能，改完让另一位助手检查有没有遗漏。'};
  }
  return {mode: 'pair', reason: '一位助手负责修改，另一位检查有没有遗漏或影响原来的功能。'};
}
