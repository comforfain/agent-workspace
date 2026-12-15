import assert from 'node:assert/strict'
import test from 'node:test'
import { excludeProjectPath, sensitiveContents } from '../server/project-scope.ts'

test('项目准备时在各层级排除凭据、数据库、依赖和构建缓存', () => {
  for (const name of [
    '.env', 'api/.ENV.local', 'web/.env.production.local', '.ssh/config', 'data/id_ed25519',
    'backend/test.pem', 'deploy/site.PFX', 'a/.npmrc', 'config/google-credentials.json',
    'a/serviceAccountKey.json', 'client_secret-abc.json', 'config/tokens.yaml', 'data/main.sqlite-wal',
    'db/local.db', 'user/cache.sqlite3-shm', '.git/', 'apps/ui/node_modules/', 'web/DIST/app.css',
    'packages\\client\\.next\\server.js', '.venv', 'api/__pycache__/load.pyc', '.workspace-data/state',
  ]) assert.equal(excludeProjectPath(name), true, name)
})

test('保留正常代码、依赖清单、忽略文件与模板', () => {
  for (const name of [
    '.gitignore', '.gitattributes', 'app/.env.example', '项目代码/任务列表.tsx', 'src/auth/login.ts',
    'src/token.py', 'src/user.db.ts', 'package-lock.json', 'Dockerfile', 'config/default.json',
    'src/building/secretary.ts', 'public/images/poster.svg', 'auth.test.ts', 'vite.config.ts',
  ]) assert.equal(excludeProjectPath(name), false, name)
})

test('在普通文件和环境模板内容里识别私钥、常见令牌和明文凭据赋值', () => {
  const value = 'aB12'.repeat(8)
  for (const text of [
    '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', '-----BEGIN ' + 'PRIVATE KEY-----',
    'sk-proj-' + value, 'github_pat_' + value, 'AKIA' + 'AB12'.repeat(4), 'Bearer ' + value,
    'export OPENAI_API_KEY=' + value, 'AWS_SECRET_ACCESS_KEY=' + value,
    JSON.stringify({client_secret: value}), 'password: "' + value + '"',
    'const accessToken = ' + JSON.stringify(value),
  ]) {
    assert.equal(sensitiveContents(Buffer.from(text)), true)
    assert.equal(sensitiveContents(Buffer.from('\ufeff' + text, 'utf16le')), true)
  }
})

test('示例值、源码变量引用与读取环境变量不会被当作已写入凭证', () => {
  for (const text of [
    'API_KEY=', 'SECRET_KEY=${APP_SECRET}', 'password: "<password>"', 'token=your-token-goes-here',
    'const token = service.getAccessToken()', 'const password = process.env.USER_PASSWORD',
    'apiKey: import.meta.env.VITE_API_KEY', 'const authorization = "Bearer " + token',
    'const secret = "replace-me"', 'export const token = "xxxxxxxxxxxxx"', 'token: currentValue',
    'const token = ++approval;', 'const privateKey = /-----BEGIN [A-Z]+/;', 'token: "temporary-test-token"',
    'const value = "task-list-view-component"', '无敏感内容'.repeat(10000),
  ]) assert.equal(sensitiveContents(Buffer.from(text)), false)
})
