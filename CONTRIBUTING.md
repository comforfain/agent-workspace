# Contributing to Agent Workspace

English and Chinese issue reports are welcome. A short example using a throwaway project is particularly helpful. Include the Windows version, Node.js version, the steps you took, what you expected and what you saw. For a Codex issue, include the CLI version and describe which action failed.

Use invented data. Remove usernames, absolute paths, private code, prompts and tokens from examples and screenshots. Keep workspace databases and raw session logs private. If a report could expose credentials or private files, use a private channel to reach the maintainer.

## Run the offline checks

Use Git, Node.js 24.12 or later and npm. Run these commands from the folder containing `package.json`.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd test
```

The build checks TypeScript and bundles the browser app. The standard tests use temporary repositories and databases, local loopback servers and test doubles for assistants. Allow several minutes on Windows. No model login is required. To run a single file, use `node --test tests/agents.test.ts`.

For a UI change, run `npm.cmd start` and try the [built-in comparison](README.md#try-the-built-in-comparison). Check that changing one page leaves the other untouched. State which flows you tried and flag anything that still needs a real account or project.

## Find the relevant code

| Directory | What lives there |
| --- | --- |
| `server/` | Local HTTP and WebSocket service, task execution, Git operations and persistence |
| `shared/` | Contracts and logic shared between the browser and the service |
| `web/` | React interface, previews and styles |
| `tests/` | Automated checks and local test fixtures |

Keep each change focused on one behavior. For a bug fix, include a test that reproduces the problem. When a change affects file writes, cancellation or model use, cover the failure path and check what remains on disk.

## 中文说明

可以用中文反馈问题。请写明系统和 Node.js 版本、操作步骤、预期结果与实际结果。涉及助手时加上 Codex CLI 版本。用虚构项目复现，移除截图里的用户名、路径、密钥和私人内容，保管好本机数据库和会话记录。

在项目目录运行上面的三条命令可完成安装、构建和离线测试。修改页面时，再按[中文上手指南](docs/first-run.zh-CN.md)操作一次，确认两版互不影响。提交改动时请说明测过哪些步骤、哪些还需要真实账号验证。
