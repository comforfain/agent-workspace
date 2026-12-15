// 只用于准备本地版本；不代替 Git 忽略规则、路径边界和符号链接检查。
const excludedNames = new Set([
  '.git', '.hg', '.svn', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker',
  '.codex', '.gemini', '.workspace-data', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc',
  '.netrc', '_netrc', '.git-credentials', '.envrc', '.htpasswd', '.ds_store', 'thumbs.db',
  'node_modules', '.npm', '.pnpm-store', '.yarn', '.cache', '.next', '.nuxt', '.output',
  '.turbo', '.vite', '.parcel-cache', 'dist', 'build', 'coverage', '.nyc_output',
  '__pycache__', '.venv', 'venv', '.tox', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.gradle', '.idea', '.vs', 'target', 'logs', 'credentials', 'secrets', '.secrets', '.auth',
  '.credentials', 'passwords', 'tokens', '.tokens', '.secret', 'google-services.json',
])
const privateExtension = /\.(?:pem|key|pfx|p12|p8|ppk|jks|keystore|kdbx|sqlite3?|db3?|mdb|accdb)(?:[-.](?:wal|shm|journal|bak|old|backup))?$/
const privateConfig = /(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|auth|(?:api|private)[_-]?keys?|service[_-]?account(?:[_-]?key)?|client[_-]?secrets?|firebase-adminsdk)(?:[._-]|$)/
const configExtension = /\.(?:json5?|ya?ml|toml|ini|conf|config|properties|txt|csv|xml|bak)$/

export function excludeProjectPath(relative: string): boolean {
  return relative.toLowerCase().split(/[\\/]/).some(part => {
    if (part === '.env.example') return false
    if (excludedNames.has(part) || /^\.env(?:$|[.-])/.test(part)) return true
    if (/^id_(rsa|dsa|ecdsa|ed25519)(?:$|[._-])/.test(part) || privateExtension.test(part)) return true
    if (/\.(?:py[co]|log|tsbuildinfo)$/.test(part)) return true
    // 保留 auth/login.ts、token.py 等业务源码。
    return privateConfig.test(part) && configExtension.test(part)
  })
}

const privateKey = /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----/
const knownToken = /\b(?:sk-[\w-]{20,}|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|glpat-[\w-]{20,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[\w-]{16,}|Bearer[ \t]+[\w+./=-]{14,})/g
const assignment = /(?:^|[^\w-])(?:[\w-]{1,64}[_-])?(?:api[_-]?key|(?:private|secret|access)[_-]?key|(?:access|refresh|auth|session)[_-]?token|(?:client[_-]?)?secret|password|passwd|token|authorization)["']?\s*[:=]\s*(?:(["'\x60])([^"'\x60\r\n]{6,512})\1|([A-Za-z0-9][\w+./=-]{7,511})(?=$|[\s,;}\]#]))/gi
const descriptiveToken = /^(?:[a-z]+[-_]){1,4}(?:token|api[-_]?key)$|(?:^|[_-])fixture(?:$|[_-])/
const placeholder = /^(?:\$\{|\$\w+$|<|\{\{|\*+$|(?:your|dummy|example|sample|placeholder|replace|redacted|fake|changeme)(?:[-_ .]|$)|x{4,}$|Bearer$|process\.env\.|import\.meta\.env\.)/i

// 识别常见明文凭据，不把配置项名称、变量引用或示例值当作真实密钥。
export function sensitiveContents(bytes: Buffer): boolean {
  const text = bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8')
  if (privateKey.test(text)) return true
  for (const [token] of text.matchAll(knownToken)) {
    if (!placeholder.test(token.replace(/^(?:sk-(?:proj-)?|Bearer\s+|gh[pousr]_)/, ''))) return true
  }
  for (const [match, quote, literal, bare] of text.matchAll(assignment)) {
    const value = (literal ?? bare).trim()
    if (/^\+\s/.test(value) || descriptiveToken.test(value)) continue
    if (!placeholder.test(value) && (quote || /[\d+/=-]/.test(value) || /[A-Z_]{5,}\s*=/.test(match))) return true
  }
  return false
}
