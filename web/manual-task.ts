export const manualLimits = {goal: 12000, title: 160, acceptance: 8000};

const checks = '逐项核对需求，列出可复现的验证步骤和结果，说明未验证的部分及已知问题。';

// 只保存用户手写的覆盖值，默认标题随需求变化。预览与提交共用同一份结果。
export function manualTask(goal: string, title: string, acceptance: string) {
  const text = goal.trim();
  const first = text.split(/[\r\n。！？｜]/, 1)[0].trim() || text;
  const payload = {
    goal,
    title: title.trim() ? title : Array.from(first).slice(0, 48).join(''),
    acceptance: acceptance.trim() ? acceptance : checks,
  };
  for (const [key, label] of [['goal', '需求'], ['title', '标题'], ['acceptance', '核对要求']] as const) {
    if (payload[key].length > manualLimits[key]) {
      return {payload, error: label + '超过 ' + manualLimits[key] + ' 字，已保留原文，请精简后再创建。'};
    }
  }
  return {payload, error: ''};
}

export const previewOptions = [
  {file: 'Preview.tsx', label: '加入可操作的预览', text: '请提供 Preview.tsx，默认导出无需参数的 React 函数组件，供我在电脑上试用主要交互。只使用 React、本地相对路径组件及普通 CSS，通过按钮和表单展示状态变化。不要依赖网络、计时器、浏览器 API 或其他第三方包。'},
  {file: 'preview.html', label: '加入外观预览', text: '请提供可独立打开的 preview.html，展示电脑浏览器中的实际页面。使用本地样式和图片，主要内容无需 JavaScript 即可显示。'},
];
