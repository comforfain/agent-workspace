# Agent Workspace

[简体中文](README.zh-CN.md) · Windows desktop preview v0.1.0 · Simplified Chinese interface · [MIT](LICENSE)

Give two Codex sessions the same starting point. Ask one to build a change and the other to review it, or let both implement it independently. Compare the results in your browser before deciding what goes back into your project.

The built-in demo shows the same six tasks in a list and a progress board. Click “专注对比” (focus mode) to try the two layouts side by side.

![The built-in demo compares a light task list with a dark progress board. Each version has its own filters and completion state.](docs/images/comparison.jpg)

## Try the built-in comparison

Use Windows with Node.js 24.12 or later and npm. Open PowerShell in the directory containing `package.json`. The first install needs access to npm or a populated cache.

```powershell
npm.cmd ci
npm.cmd start
```

Open [the local workspace](http://127.0.0.1:4317). Keep the terminal open while using the app. Press `Ctrl+C` there to stop it.

1. On the first screen, click “看看两版网页有什么不同” (compare two pages). If the project already has tasks, open “协作任务” (tasks) and select “试用示例” (try the demo).
2. In A, select “待办” (to do) and click “确认首页交互细节”. A drops from three pending items to two. B stays at 50% complete.
3. Click “重置” (reset) in A to restore the list. “检查交互” (check interactions) tests separate copies of both pages.

The example runs locally after installation. You can try it without a Codex account, a Git repository or Docker.

## Work on your own project

For AI tasks, install Git and sign in to Codex CLI on this computer. Use the plus button beside “本地项目” (local projects) to add a folder. The startup directory is already listed. Start with a disposable project you trust.

| Goal | Where to start | What happens |
| --- | --- | --- |
| Understand existing code | 新建会话 | A and B are separate read-only chats. Sending a message uses Codex. |
| Have a change reviewed | 修改项目 → 双人协作 | A edits a working copy. B reviews it. If needed, A can make one correction and B can check it again. |
| Compare implementations | 修改项目 → 两人各做一版 | A and B start from the same Git commit in separate worktrees. You can inspect the changes and available checks side by side. |
| Explore a page design | 制作网页 | Preview supported components, combine ideas from two pages and export an adopted page as HTML or ZIP. |

In “制作网页”, describe the page you want, then click “查看协作计划” to review the plan and the maximum number of model calls. You can edit the request before starting either assistant.

![A sample request for two task page layouts, with both Codex sessions and the button to review the plan.](docs/images/start.jpg)

Before work starts, review the file list. Preparing a folder may initialize Git or create a local commit containing your existing changes when you confirm. Applying a candidate is a separate decision. Inspect the file list under “用这一版” before confirming “确认修改原项目”. If the branch or files have changed since then, automatic undo may be unavailable.

## Privacy and limits

The server listens on `127.0.0.1`. Local history, including prompts and results, is stored under `%LOCALAPPDATA%\AgentWorkspace` by default. Keep this folder out of public repositories.

Codex requests use your account quota and can send prompts, source code and check results to the model service. Check what you share, especially before sending screenshots. Git worktrees share repository history. Only use projects you trust.

Both assistants use Codex in this preview. Antigravity detection reports the installed version only. Live previews, Docker trials and automatic checks support specific project layouts. Test the behavior you care about before applying changes.

## More

The [first-run walkthrough](docs/first-run.zh-CN.md) and [workflow guide](docs/workflows.zh-CN.md) are in Chinese. See [Contributing](CONTRIBUTING.md) for offline tests and how to report a problem. Agent Workspace is distributed under the [MIT License](LICENSE).
