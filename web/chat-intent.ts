// 只识别明确的修改指令，供工作台询问用户怎么继续。既不发送消息，也不授权执行。
const question = /[?？]|请问|怎么|如何|为何|为什么|怎样|能否|是否|什么|哪些|多久|多少|几步|可不可以|能不能|[吗呢][。！\s]*$/u;
const advice = /只读|思路|建议|方案|讨论|(?:只|仅|先)(?:要|需(?:要)?|做|帮我|给我?)?(?:个|一份)?(?:分析|解释|说说|看看|描述|规划|计划)/u;
const noChange = /(?:不要|别|不用|无需|禁止|不许|不必|不需要|不)(?:直接|实际|真的|去)?(?:动手|执行|实现|写入|(?:改动?|修改|动)(?:任何|这个|当前|原)?(?:代码|项目|文件|程序)?(?=[，,。！!；;\s]|$))/u;
const prefix = /^(?:(?:您好|你好|请[你您]?|麻烦[你您]?|辛苦[你您]?|[你您]?帮我们?|帮忙|给我|我想|我要|我需要|现在|直接|立刻|需求(?:如下)?[：:]|[-*] |1[.、)])[\s，,。！!：:]*)+/u;
const target = /程序|项目|代码|文件|页面|主页|首页|网页|网站|软件|应用|系统|界面|功能|逻辑|登录|注册|接口|模块|组件|按钮|列表|表单|筛选|搜索|样式|布局|报错|错误|异常|缺陷|崩溃|闪退|测试|脚本|数据库|服务端|前端|后端|\b(?:bug|ui|api)\b|\.(?:[jt]sx?|vue|py|css|html|go|java|rs)\b/iu;
const change = /重新设计|修改|改|重构|修好|修复|修正|修一?下|解决|新增|增加|添加|加入|实现|开发|优化|调整|更新|重写|重做|删除|移除|完善|搭建|创建|加(?:一个|个|上|一下|筛选|搜索|按钮)|做一个|做个/u;
const followUp = /^(?:把|将)?(?:这个|这里|它|这版)?(?:修改|改改?|修好|修复|修一?下|重做|重构|优化)(?:一下|下|一遍|好)?吧?$/u;

export function needsProjectChoice(prompt: string) {
  // 整段检查只读约束，但只在开头找指令。不能把后面粘贴的日志、引文当作需求。
  const text = prompt.trim().replace(prefix, '').replace(/^(?:按照?|根据)(?:刚才的|上面的|这个|之前的)?(?:方案|建议)[，,\s]*/u, '');
  if (!text || question.test(text) || advice.test(text) || noChange.test(text)) return false;
  const first = text.slice(0, 240).replace(prefix, '').split(/[，,。！!；;：:\n]/u, 1)[0];
  if (first.length > 1 && followUp.test(first)) return true;
  if (/^(?:分析|解释|讲解|介绍|说明|看看|查看|检查|告诉我|总结|评估|翻译|讨论|查找|梳理)/u.test(first)) return false;
  if (!target.test(first) || /这段话|文章|项目(?:总结|报告|介绍)|读书笔记|(?:修改|修复|更新)(?:了|过|记录|完成|以后|之后)/u.test(first)) return false;
  const index = first.search(change);
  if (index <= 0) return index === 0;
  const subject = first.slice(0, index).trim();
  // 「把任务列表改成…」「任务页面增加…」允许目标在动作之前。
  if (/[“「『‘][^”」』’]*$/u.test(subject) || subject.split(/["\x60]/u).length % 2 === 0) return false;
  return /^(?:把|将|在|为|给|对).{1,50}$/u.test(subject)
    || (/^[\p{Script=Han}a-zA-Z0-9_.-]{1,32}$/u.test(subject) && target.test(subject));
}
