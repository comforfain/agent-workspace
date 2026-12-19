import {goalText} from './goal-text.ts';

const checks = {
  fix: '用本地示例重现问题，修复后按相同步骤复查，再核对原本正常的情况。',
  filter: '用示例数据切换筛选条件，核对结果是否符合条件，改回原条件后结果应恢复。',
  search: '分别搜索能找到和找不到的关键词，核对结果，确认没有残留上次的内容。',
  both: '分别用能匹配和不能匹配的示例检查搜索和筛选，确认结果没有遗漏或多余的条目。',
  sort: '核对排序结果是否符合要求，确认排序后没有漏掉条目，也没有多出条目。',
  cosmetic: '核对改动处的文字和样式是否符合要求，确认没有影响原来的操作。',
  preserve: '用同一组示例对比修改前后的结果，确认原有业务逻辑保持不变。',
  refactor: '用同一组示例对比重构前后的结果，检查有没有需求之外的变化。',
  desktop: '在电脑上查看页面，确认文字清晰，主要内容和操作区没有重叠或被遮挡。',
};

const stop = /(?:不要|不必|不需要|不用|无需|别|禁止|不)(?:实际|直接|自动|再)?(?:执行|运行|动手|(?:动|改|修改|写)(?:任何)?(?:代码|文件)|跑?测试|验收|验证)|(?:只|仅)(?:想|要|需|做|先|给我)?(?:讨论|分析|解释|咨询|看方案|给方案|出方案|写方案|阅读|读代码)|(?:怎么|如何)实现/;
const denied = /不要|请勿|禁止|无需|不用|不想|不必|不需要|不希望|不打算|不应|暂缓|取消|移除|删除|去掉|跳过|排除|(?:不|别)(?:再|做|加|改|增|新增|添|重构|支持|实现|修复|考虑|处理|涉及|包括|保留|调整|动|允许|进行)/;
const change = /增加|新增|添加|加|实现|支持|做|开发|设计|调整|优化|改|修正|修复|修好|修一下|解决|重构|重写|替换|更换|调大|调小|美化/;
const appearance = /标题|文案|文字(?!识别|处理|转语音)|错别字|笔误|标点|样式|字号|字体|颜色|配色|间距|边距|行高|圆角|[红橙黄绿青蓝紫黑白灰]色/;
const keep = /(?:保留|保持|维持|不(?:要)?(?:改动?|修改|改变|影响|破坏))(?:现有|已有|原来|原有|之前|其他)?的?(?:业务)?(?:逻辑|功能|行为)|(?:业务逻辑|原有功能)不变/;

// 建议只从明确要求修改的文字中选取，引用、示例和代码不当作任务。
export function goalChecks(goal:string):string[] {
  if (!goal.trim() || goal.length > 12000) return [];
  const text = goalText(goal).replace(/[ \t]+/g,'');
  if (stop.test(text)) return [];
  const parts = text.split(/[,。;!?\r\n]+|但是?|而是|(?=只(?:改|调整|修正|修改))/).filter(Boolean);
  // “不改变原有业务逻辑的前提下增加筛选”中，否定只约束逻辑。
  const requested = parts.map(part => part.replace(keep,''))
    .filter(part => !denied.test(part) && (change.test(part) || /按.{1,40}排序/.test(part)));
  if (!requested.length) return [];

  // 同一句里“修复标题和登录接口”包含功能修复，不能只检查外观。
  const changes = requested.filter(part => !appearance.test(part) ||
    (/(?:和|与|以及|、|并修复)/.test(part) && /接口|权限|逻辑|功能|数据|登录/.test(part)) ||
    /重构|重新设计|报错|失败|故障|异常|无法|(?:加|实现|支持).{0,8}(?:筛选|搜索|排序)/.test(part));
  if (!changes.length) return [checks.cosmetic];
  // “给搜索页加筛选”中，修改动词之前的搜索页只是位置。
  const targets = changes.map(part => part.slice(Math.max(0,part.search(change))));
  const filter = targets.some(part => /筛选|过滤条件/.test(part));
  const search = targets.some(part => /搜索|检索/.test(part));
  const result:string[] = [];
  if (changes.some(part => /修复|修好|修一下|解决/.test(part))) result.push(checks.fix);
  if (filter || search) result.push(filter && search ? checks.both : filter ? checks.filter : checks.search);
  if (targets.some(part => /排序/.test(part))) result.push(checks.sort);
  if (parts.some(part => !/不(?:要)?(?:保留|保持|维持)/.test(part) && keep.test(part))) result.push(checks.preserve);
  else if (changes.some(part => /重构/.test(part))) result.push(checks.refactor);
  if (changes.some(part => /页面|网页|界面|首页|主页|布局/.test(part) &&
    /设计|重做|调整|布局|美化|制作|开发|桌面端|电脑端/.test(part) && !/手机|移动端/.test(part))) result.push(checks.desktop);
  return result.slice(0,3);
}
