import { isModelDenied, modelDeniedMessage } from '../shared/model-access.ts';
import { pairSaveIssue } from '../shared/pair.ts';

const login = '服务没能验证你的身份。请检查 Codex 的登录状态，必要时重新登录。';
const quota = '当前账号的可用额度不足。请先查看账号用量，等有额度后再开始。';
const rate = '短时间内发出的请求太多了。请稍等一会儿再开始。';
const connection = '助手没能连上服务，或连接中途断了。请检查网络，等连接稳定后再开始。';

// 只认服务错误本身的类型或错误码，不在回复、日志、请求地址中搜索关键词。
function serviceIssue(text: string) {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  let status: string | undefined;
  for (let depth = 0; depth < 3; depth++) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const item = value as Record<string, unknown>;
    if ('role' in item || 'item' in item || ('kind' in item && item.kind !== 'error')) return;
    for (const key of ['status', 'statusCode', 'status_code']) {
      const current = item[key];
      if (current === undefined) continue;
      if (current !== 401 && current !== '401' && current !== 429 && current !== '429') return;
      if (status && String(current) !== status) return;
      status = String(current);
    }
    if ('error' in item) {
      if (item.code != null || (item.type !== undefined && item.type !== 'error' && item.type !== 'turn.failed')) return;
      value = item.error;
      continue;
    }
    const code = item.code ?? item.type;
    const {type} = item;
    if (type !== undefined && type !== code && type !== 'error' && type !== 'invalid_request_error' && type !== 'authentication_error') return;
    if (status !== '401' && type !== 'authentication_error') {
      if (code === 'usage_limit_reached' || code === 'insufficient_quota') return quota;
      if (code === 'rate_limit_exceeded') return rate;
    }
    if (status === '429') return;
    if (code === 'invalid_api_key') return '服务不接受当前的 API 密钥。请检查 Codex 使用的密钥是否有效。';
    if (code === 'authentication_error' || code === 'token_expired' || code === 'refresh_token_reused') return login;
    return;
  }
}

export function executionIssue(error: string | null | undefined, ...models: (string | null | undefined)[]) {
  const text = error?.trim();
  if (!text || text.length > 32768) return;
  // 写入端可能保存原始拒绝证据，也可能已转换为对应模型的中文提示。
  for (const model of models) {
    if (model && (isModelDenied(text, model) ||
      (/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(model) && text === modelDeniedMessage(model)))) {
      return modelDeniedMessage(model);
    }
  }
  if (text.startsWith('{')) return serviceIssue(text);
  if (text === '执行超时' || text === 'Codex 运行超过 15 分钟') return '这一步用时太久，已超时。';
  if (text === 'Codex 已返回结果，但进程在 30 秒内未正常退出。') return '助手已回复，但退出时超时了。请先核对留下的文件。';
  if (text === '未找到 Codex CLI') return '工作台找不到 Codex。请在终端里检查能否启动 Codex。';
  const sandbox = /^Codex Windows (?:写入沙盒未就绪，本轮未启动|只读沙盒未就绪，未调用模型)。/.test(text);
  const windows = sandbox || /^windows sandbox:/i.test(text);
  if (windows ? /\bCryptUnprotectData failed:\s*\d+\b/i.test(text) : /^CryptUnprotectData failed:\s*\d+\.?$/i.test(text)) {
    return 'Windows 读不出启动终端需要的本机信息。请确认 Windows 账号和之前使用 Codex 时一致，再检查 Codex 能否在终端里启动。';
  }
  if (sandbox) return 'Windows 没能准备好助手的运行环境，这一步没有启动。请先检查 Codex 能否在终端里运行。';
  if (/^(?:服务不可用。?$|unexpected status 503 Service Unavailable\b)/i.test(text)) return '服务不可用。请等服务恢复后再开始。';
  if (/^(?:(?:connect|read|getaddrinfo) )?(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)(?:\s|$)/.test(text) ||
    /^(?:error sending request for url \(|连接超时$)/i.test(text)) return connection;
  if (/^stream disconnected before completion:/i.test(text)) return '助手还没回复完，连接就断了。请检查网络和已保存的修改。';
  if (/^(?:You've hit your usage limit|You exceeded your current quota)(?:[.,\s]|$)/i.test(text)) return quota;
  if (/^Rate limit reached for /i.test(text)) return rate;
  if (/^(?:Not logged in\.?$|Your access token could not be refreshed\b|unexpected status 401 Unauthorized\b)/i.test(text)) return login;
}

// 部分本机提示后面附有助手的整段回答，警告栏只保留工作台确认的事实。
export function pairIssue(error: string) {
  if (/^(?:A 已回复，但进程收尾超时。)?(?:副本里没有发现文件改动。|副本里没有可审查的改动，未调用 B。)(?:\r?\n|$)/.test(error)) {
    return error.split(/\r?\n/, 1)[0];
  }
  switch (error) {
    case pairSaveIssue:
    case 'A 修复后文件没有变化，已保留首次审查意见，未再次调用 B。':
    case 'A 没有改动上一版，暂时没有新内容可以检查。原先的版本还在。':
    case '检查期间 A 的文件发生变化，请核对项目副本。':
    case 'A 的文件和保存时不一样了。已停止检查，请先核对副本。':
    case '审查期间 A 的文件发生变化，已丢弃结论，不会继续自动修改。':
    case '项目版本已变化，请重新创建任务。':
    case '上次工作台关闭时协作尚未结束。已保留工作目录，不会自动再次调用模型。':
    case 'B 的审查结果不完整或与本次改动不符，已停止自动处理。':
    case '评审尝试调用工具，已取消并丢弃结果。':
    case '缺少检查助手，已停止。':
      return error;
    case '审查材料超过 128 KiB，请缩小任务或在本机检查。':
      return '这次改动太多，检查助手一次看不完。可以把需求拆成几个小任务。';
    case '默认模型未完成只读评审，未更改人工审查记录。':
      return '助手没能完成检查。请先核对已保存的修改。';
    default:
      return '这一步没能完成，暂时还不知道原因。请先核对项目副本里的文件。';
  }
}
