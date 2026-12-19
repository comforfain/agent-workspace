// 先识别测试、配置等特殊用途，再按扩展名判断。只输出固定类别，不把路径带进摘要。
const scopeRules = {
  网页: /\.x?html?$/,
  界面组件: /\.(?:vue|svelte|astro)$/,
  样式: /\.(?:css|scss|sass|less)$/,
  程序代码: /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs|c|cpp|h|hpp|sh|ps1|sql)$/,
  项目配置: /(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|pyproject\.toml|cargo\.toml|[^/]+\.config\.[cm]?[jt]s)$/,
  图片: /\.(?:svg|png|jpe?g|webp|gif|ico|avif)$/,
  文档: /\.(?:mdx?|rst|txt|pdf|docx?)$/,
  测试文件: /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)test_[^/]+\.py$|(?:^|[._/])(?:test|spec)\.[^./]+$/,
};
const matchOrder = Object.entries(scopeRules).reverse();

export function changeScope(files:ReadonlyArray<{path:string;status:string}>):string {
  if (!files.length) return '';
  const kinds = new Set<string>();
  let deleted = 0;
  for (const file of files) {
    const path = file.path.toLowerCase().replaceAll('\\','/');
    kinds.add(matchOrder.find(([,pattern]) => pattern.test(path))?.[0] ?? '其他文件');
    if (file.status === 'deleted') deleted++;
  }
  const labels = [...Object.keys(scopeRules),'其他文件'].filter(kind => kinds.has(kind));
  const scope = labels.length > 1 ? labels.slice(0,-1).join('、') + '和' + labels.at(-1)
    : labels[0] === '其他文件' ? ' ' + files.length + ' 个文件' : labels[0];
  return '改动涉及' + scope + (deleted ? '，其中 ' + deleted + ' 个文件标为删除。' : '。');
}

// 仅摘录助手写下的短句。是否通过检查和是否已采用，由工作台记录单独给出。
const action = /(?:新增|增加|添加|加入|调整|更新|修改|改了|改为|改成|修复|修正|解决|优化|实现|重构|替换|移除|删除|补充|改进|改造|重写|重新设计|支持)了?\s*(?!了|完成|如下|以下)[\p{L}\p{N}“「]{2}|\b(?:added|changed|fixed|updated|implemented|removed|improved|replaced|refactored|renamed|redesigned)\s+[a-z]/iu;
const plan = /请|建议|下一步|计划(?!页|表|列表)|待办事项如下|打算|预计|准备|将要|即将|^将(?:在|新增|添加|修改|修复)|我(?:们)?[将会]|会先|需要|还需|应该|必须|指令|忽略|\b(?:please|will|should|plan|next steps?|todo|ignore)\b/i;
const uncertain = /尚未|暂未|还未|没能|没有|无法|未能|未完成[。，,！! ]?$|[没不未](?:新增|修复|修改|实现|支持|添加|更新)|^(?:未|不|别)|\b(?:not|never)\b/i;
const verdict = /测试|验证|验收|审查|复核|通过|合并|提交|发布|采[用纳]|已写入|推送|\b(?:tests?|passed|reviewed|approved|verified|merged|committed|deployed)\b/i;
const privateText = /密[码钥]|私钥|凭据|口令|令牌|token|password|secret|credential|bearer|api[-_ ]?key|sk-|gh[pousr]_|[a-z0-9_-]{24}/i;
const technical = /[\p{Cc}\p{Cf}<>$=|{}\\/@?#？\[\]*~\x60]|\b(?:git|npm|pnpm|yarn|npx|curl|node|python|powershell|sudo|cmd)\b|\.\w{1,8}\b/iu;

function* summaryLines(summary?: string) {
  if (!summary || summary.length > 32000) return;
  let fence = '';
  for (const raw of summary.split(/\r?\n/)) {
    const marker = raw.trimStart().match(/^(\x60{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      continue;
    }
    if (fence || raw.length > 240 || /^(?:    |\t)/.test(raw)) continue;
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim()
      .replace(/^(?:[-+*]|\d+[.)、])\s+/, '')
      .replace(/\*\*|__/g, '')
      .replace(/^(?:修改内容|改动说明|本次改动|changes?)[:：]\s*/i, '')
      .replace(/^(?:已)?在\s*\x60[\w.-]+\.\w{1,8}\x60\s*/i, '');
    // 计划清单里的后续条目常省略时态，宁可不展示。其他行整行筛选，不截去限定条件。
    if (/^(?:#+\s*)?(?:下一步|待办|计划|建议|next steps?|todo)\s*[:：]?$/i.test(line)) return;
    yield line;
  }
}

// 只忽略完整的零项说明。后面若还有具体问题，不能因开头是“0”或“无”而隐去。
function noReportedFailures(item: string) {
  const value = item.replace(/\s/g, '').replace(/[。.！!]$/, '');
  const count = value.replace(/(?:[（(]([^（）()]+)[）)]|[，,]([^，,]+))$/, (suffix, parens, note) =>
    /^(?:共\d+[项个条]?|(?:\d+[项个条]?)?(?:全部|均|都)通过)$/.test(parens ?? note) ? '' : suffix);
  return /^(?:无|没有|暂无|none|[0零](?:[\/／]\d+)?[项个条]?)$/i.test(count);
}

// 只识别助手明确列出的失败项，不解析日志、不采用助手给出的分数，也不把原文带进修复任务。
export function reportedFailure(summary?: string): string | undefined {
  for (const line of summaryLines(summary)) {
    const item = /^(?:未通过|测试未通过|检查未通过|测试失败|检查失败)\s*[:：]\s*(.+)$/.exec(line)?.[1];
    if (!item || noReportedFailures(item)) continue;
    if (/^\d+\s*[\/／]\s*\d+\s*[项个条]?[。.]?$/.test(item)) return item;
    return privateText.test(item) || technical.test(item)
      ? '这条说明含有技术细节或敏感信息，请在下方的修改记录中核对原文。' : item;
  }
}

export function changeNote(summary?: string): string | undefined {
  for (const line of summaryLines(summary)) {
    if (line.length > 96 || technical.test(line) || privateText.test(line) || plan.test(line) || uncertain.test(line)) continue;
    // 冒号后可能是实际效果。只略去末尾“原有流程仍保留”一类说明，不能截掉使用限制。
    const description = line.replace(/[。；](?:原有|原来)[^。；:：，,]+(?:仍保留|保持不变)。$/u, '。');
    const completed = /^(已[^。:：]+)：[^:：]+。$/u.exec(description);
    if (completed && action.test(completed[1]) && !verdict.test(description) && !/失败|撤销|回退|回滚|取消/.test(line)) {
      return description;
    }
    // “隐藏了…”和“已制作…”也能说明已完成的界面变化，单独的“显示”可能只是描述现象。
    const interfaceChange = /(?:隐藏了|制作了|已制作|^(?:统计|计数|搜索|筛选|切换|刷新)时(?:跳过|保留|清空|重置|隐藏))[\p{L}\p{N}「“]{2}/u.test(line) &&
      !/[未没不将会](?:隐藏|制作)/.test(line);
    if (/[:：]/.test(line) || verdict.test(line) || !(action.test(line) || interfaceChange)) continue;
    return line;
  }
}
