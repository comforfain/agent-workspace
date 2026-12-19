# Contributing to Agent Workspace

English and Chinese issue reports are welcome. A short example using a throwaway project is particularly helpful. Include the Windows version, Node.js version, the steps you took, what you expected and what you saw. For a Codex issue, include the CLI version and describe which action failed.

Use invented data. Remove usernames, absolute paths, private code, prompts and tokens from examples and screenshots. Keep workspace databases and raw session logs private. If a report could expose credentials or private files, use a private channel to reach the maintainer.

## Run the offline checks

Use Git, Node.js 24.12 or later and npm. Run these commands from the folder containing `package.json`.

```powershell
npm.cmd ci --include=dev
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

### 改协作流程前先核对已有功能

先按[协作指南](docs/workflows.zh-CN.md)走一遍用户遇到问题的步骤。记录在哪一步、哪一版、看到什么，以及期望看到什么。已有入口能够完成的操作，优先检查原入口的提示和状态。在下表对应的测试里复现差异，再修改代码。

| 用户要做的事 | 已有实现 | 回归测试要确认的行为 |
| --- | --- | --- |
| 看分工和用量 | [需求判断](web/method-advice.ts)、[确认任务](web/tasks.tsx) | [分工建议](tests/method-advice.test.ts)能区分引用和要求。[保存的选择](tests/task-flow.test.ts)要保留关闭自动修复的设置。 |
| 查看协作进度或接着做 | [执行过程](web/task-progress.tsx)、[双人协作](web/pair.tsx) | [进度](tests/task-progress.test.ts)按实际步骤显示。[A 续写](tests/resume-writer.test.ts)和 [B 补审](tests/resume-review.test.ts)分别核对留下的文件。 |
| 比较两版并决定先试哪版 | [结果摘要](web/result-brief.tsx)、[两版比较](web/result-comparison.ts) | [摘要](tests/result-brief.test.ts)和[验收详情](tests/result-review.test.ts)中同一版的状态须一致。等待中的版本不能用旧结论代替本次结果。 |
| 把改动放回项目 | [采用预览](web/result-actions.tsx) | [采用和撤销](tests/result-merge.test.ts)必须核对版本和实际影响的文件。 |
