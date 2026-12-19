export const manualLimits = {goal: 12000, title: 160, acceptance: 8000};

const checks = '逐项核对需求，列出可复现的验证步骤和结果，说明未验证的部分及已知问题。';

// 预览是交付方式。只在构造发送内容时附上要求，不把它写回用户的输入框。
export function manualTask(goal: string, title: string, acceptance: string, suggestions: string[] = [], previewId = '') {
  const embedded = previewOptions.some(option => goal.includes(option.text));
  const preview = embedded ? undefined : previewOptions.find(option => option.id === previewId);
  const text = requestOnly(goal).trim();
  const first = text.split(/[\r\n。！？｜]/, 1)[0].trim() || text;
  const payload = {
    goal: text && preview ? goal + '\n' + preview.text : goal,
    title: title.trim() ? title : Array.from(first).slice(0, 48).join(''),
    acceptance: acceptance.trim() ? acceptance : [...suggestions, checks].join('\n'),
  };
  let error = embedded && !text ? '还没写要改什么，请在预览要求前写下你的需求。' : '';
  for (const [key, label] of [['goal', '需求'], ['title', '标题'], ['acceptance', '核对要求']] as const) {
    if (payload[key].length > manualLimits[key]) {
      error = key === 'goal' && preview && goal.length <= manualLimits.goal
        ? '加上预览要求后，需求超过 ' + manualLimits.goal + ' 字。请精简需求或将预览改为「不需要」。'
        : label + '超过 ' + manualLimits[key] + ' 字，已保留原文，请精简后再创建。';
      break;
    }
  }
  return {payload, error, preview, embedded};
}

// 单人和双人只读 HTML，普通并行任务也能试用同一格式。换分工时无需改写需求。
export const previewOptions = [
  {id: 'interactive', label: '能试按钮', text: '请提供可独立打开的 preview.html，用虚构数据展示改完的电脑页面。首屏无需脚本即可显示。' +
    '把样式和普通脚本写在页面里，给按钮、输入框和要更新的内容各设唯一 id。用 document.getElementById 找到元素，' +
    '用 addEventListener 监听 click、input 或 change，用 textContent 或 hidden 展示操作结果。不要用模块、外部依赖、网络请求或计时器。'},
  {id: 'appearance', label: '只看外观', text: '请提供可独立打开的 preview.html，展示电脑浏览器中的实际页面。使用本地样式和图片，主要内容无需 JavaScript 即可显示。'},
] as const;

// 只在判断意图、检查空白和生成标题时剔除完整模板。输入框、发送和保存均保留手写原文。
export function requestOnly(goal: string) {
  return previewOptions.reduce((text, option) => text.replaceAll(option.text, ''), goal);
}

// 保存后的任务只存完整需求。仅识别最后单独一行的完整模板，普通文件名或手写说明仍是需求的一部分。
export function splitPreview(goal: string) {
  const last = goal.lastIndexOf('\n');
  const preview = previewOptions.find(option => goal.slice(last + 1) === option.text);
  return {description: preview ? goal.slice(0, Math.max(last, 0)) : goal, preview};
}
