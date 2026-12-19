// 只看单条命令开头能确认的动作，绝不把参数、目录或助手回复拼入进度。
const actions: [RegExp,string][] = [
  [/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?test|node(?:\.exe)? --test|(?:python3?(?:\.exe)? -m )?(?:pytest|unittest)|vitest|jest)(?: |$)/i,'运行测试'],
  [/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? run build|vite build|cargo build)(?: |$)/i,'构建项目'],
  [/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? run (?:lint|typecheck)|(?:npx )?(?:tsc --noEmit|eslint)|node --check)(?: |$)/i,'检查代码'],
  [/^git (?:status|diff)(?: |$)/i,'查看文件改动'],
  [/^(?:Get-ChildItem|ls|dir|rg --files|git ls-files)(?: |$)/i,'查看文件列表'],
  [/^(?:Get-Content|cat|head|tail) /i,'阅读文件'],
  [/^(?:Select-String|rg|grep|git grep) /i,'搜索内容'],
]

export function commandActivity(command:string):string | undefined {
  // 原生适配器最多保留 1500 字，达到上限时无法判断后面还有没有其他操作。
  if (typeof command !== 'string' || command.length >= 1500 || /[\p{Cc}\p{Cf};&|<>$`]/u.test(command)) return
  let text = command.trim().replace(/ +/g,' ')
  // 只解一层常见的命令行包装，不解释脚本或在任意位置搜索关键词。
  const shell = text.match(/^("[^"]+"|'[^']+'|\S+) (.+)$/)
  if (shell) {
    const name = shell[1].replace(/^["']|["']$/g,'').split(/[\\/]/).at(-1) ?? ''
    const ps = /^(?:pwsh|powershell)(?:\.exe)?$/i.test(name)
    if (ps || /^(?:sh|bash|zsh)$/.test(name)) {
      const body = ps ? shell[2].match(/^(?:-(?:NoLogo|NoProfile|NonInteractive) )*-Command (.+)$/i)?.[1]
        : shell[2].match(/^-l?c (.+)$/)?.[1]
      if (!body) return
      const quoted = body.match(/^(['"])(.+)\1$/)
      if (!quoted && !ps) return
      text = (quoted?.[2] ?? body).trim()
    }
  }
  if (/(?:^| )(?:--help|--version|-h)(?: |$)/i.test(text)) return
  return actions.find(([pattern])=>pattern.test(text))?.[1]
}

export function recentActivity(action:string | undefined,count:number,capped=false):string | undefined {
  if (!Number.isSafeInteger(count) || count < 1 || !actions.some(([,name])=>name===action)) return
  return '最近尝试' + action + ' · 已记录' + (capped ? '至少' : '') + ' ' + count + ' 次操作'
}
