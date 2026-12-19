# Agent Workspace

[简体中文](README.zh-CN.md) · Windows desktop preview v0.2.0 · Simplified Chinese interface · [Release notes in Chinese](CHANGELOG.md) · [MIT](LICENSE)

Give two Codex sessions the same starting point. Ask one to build a change and the other to review it, or let both implement it independently. Compare the results in your browser before deciding what goes back into your project.

The built-in demo shows the same six tasks in a list and a progress board. Click “专注对比” (focus mode) to try the two layouts side by side.

![The built-in demo compares a light task list with a dark progress board. Each version has its own filters and completion state.](docs/images/comparison.jpg)

## Start on Windows

When upgrading from v0.1.0, exit the old server and back up the full workspace data directory. Keep your projects and Git worktrees in place. See the [upgrade steps in Chinese](CHANGELOG.md#升级步骤).

Install Node.js 24.12 or later with npm. Extract the entire source package and double-click `启动工作台.cmd` next to `package.json`. If the `node_modules` folder is missing, the launcher runs `npm.cmd ci --include=dev`. The first install needs access to npm or a populated cache.

When the terminal shows the address, open [http://127.0.0.1:4317](http://127.0.0.1:4317) in your browser. Keep the terminal open. If the workspace is already running, the launcher just displays the address. Closing the browser leaves the server running. Once your tasks finish, click “退出工作台” (exit) and confirm, or press `Ctrl+C` in the original terminal.

To install and start manually, open PowerShell in the source directory. The app needs development dependencies such as TypeScript and Vite at startup. If an existing installation is incomplete, the launcher leaves it in place and asks you to repair it.

```powershell
npm.cmd ci --include=dev
npm.cmd start
```

For later starts, run `npm.cmd start`. Use the command line for a custom port or data directory.

## Try the built-in comparison

1. On the first screen, click “看看两版网页有什么不同” (compare two pages). If the project already has tasks, open “协作任务” (tasks) and select “试用示例” (try the demo).
2. In A, select “待办” (to do) and click “确认首页交互细节”. A drops from three pending items to two. B stays at 50% complete.
3. Click “重置” (reset) in A to restore the list. “检查交互” (check interactions) tests separate copies of both pages.

The example runs locally after installation. You can try it without a Codex account, a Git repository or Docker.

## Work on your own project

To start a new project, choose “新建项目” on the home screen. Enter a name, choose where to save it and check the full path. Click “创建并写需求” to create an empty folder with that name and describe your request. If you already have an empty folder, choose “使用已有空文件夹” and select it. In both cases, pick a location outside existing Git repositories and task worktrees.

To edit an existing project, choose “改已有项目” and select a listed project or its root folder. Before starting an AI task, install Git and sign in to Codex CLI on this computer.

Choose “管理” next to “本地项目” in the sidebar to open a folder in Windows Explorer, check its file size or reconnect a project you moved. “从列表移除” hides the project and keeps its files, chats and tasks. To bring it back, select it under “已移除” and click “恢复到列表”.

Under “管理”, select “任务副本” and click “检查并统计” to check the size and status of registered Git worktrees by task. Expand a copy to see its path and branch. Keep registered copies in place, even when unchanged. Project path checks and linked chats still depend on them.

Expand a copy to [archive changes or restore a missing worktree](docs/workflows.zh-CN.md#归档改动和恢复缺失的副本). Local archives store new and modified files and a list of deletions. You can download them as ZIP files. Without a usable archive or verified snapshot, rebuilding from the original branch restores only the files from the start of the task.

In “修改项目” (edit project), describe the change, select a workflow and click “下一步，确认任务” (review task). You can also start from a project chat with “自动协作” and “查看安排”. Check the project path, acceptance criteria, models and call limit. Click “调整分工” to change the workflow. Once you confirm, the workspace saves the task, creates two working copies and starts the selected assistants. Choose “仅保存任务” (save for later) to save the request without creating copies or using model quota.

| Goal | Where to start | What happens |
| --- | --- | --- |
| Understand existing code | 新建会话 | Ask either assistant or choose “双人讨论” for a read-only discussion where B checks A’s response. |
| Make a small change | 修改项目 → 单人修改 | A edits one copy in a single pass. The workspace runs local checks. |
| Have a change reviewed | 修改项目 → 双人协作 | A edits a working copy. B reviews it. If needed, A can make one correction and B can check it again. |
| Compare implementations | 修改项目 → 并行竞技 | A and B start from the same Git commit in separate worktrees. You can inspect the changes and available checks side by side. |
| Explore a page design | 制作网页 | Preview supported components, combine ideas from two pages and export an adopted page as HTML or ZIP. |

In “制作网页”, describe the page you want, then click “查看协作计划” to review the plan and the maximum number of model calls. You can edit the request before starting either assistant.

![A sample request for two task page layouts, with both Codex sessions and the button to review the plan.](docs/images/start.jpg)

Before work starts, review the file list. Preparing a folder may initialize Git or create a local commit containing your existing changes when you confirm.

## Review and apply a result

Open a task from “最近任务” (recent tasks) or the project’s “任务列表” (task list). The summary explains what changed, how it worked, which issues remain and what to do next. Click “查看改动前后” to compare file contents. Try the preview when available.

Click “一键验收” to check one version or “验收两版” to compare A and B. “复测通过” means a previously failing check now passes. Try any interactions marked “还要核实” yourself. Project-specific tests run separately.

In “制作网页”, you can export an adopted page as HTML or ZIP. In “修改项目”, click “预览采用改动” or “核对删除清单” to review the files before applying changes. Tick the confirmation box and click “确认修改原项目”. To review an undo, return to the same task and click “查看撤销范围”. If the branch or files change later, automatic undo may be unavailable. [Tasks that passed function checks](docs/workflows.zh-CN.md#把改动写回项目或撤销一次修改) use “预览合并” and “预览回退” instead.

## Recover a task after a lost connection

Keep the original tab open. If you changed tabs or cleared browser storage, check the project’s task list first.

| What you submitted | What to do next |
| --- | --- |
| Saved or started a task in “修改项目” | In “核对上次保存”, click “再查一次” to check again. Click “查看已建任务” to open the saved task. |
| Started a page in “制作网页” | Wait for the automatic lookup. Click “重新核对” to check again, then “打开原任务” to open the task. The lookup uses no model quota. Confirming a new run can use quota if the original request never arrived. |
| Requested a follow-up with “接着改” or “反馈新问题” | Keep the same version and instructions. Click “核对并继续” to open the existing task or create one if it was never saved. The assistants wait for your confirmation to start. |

## Privacy and limits

The server listens on `127.0.0.1`. Local history, including prompts and results, is stored under `%LOCALAPPDATA%\AgentWorkspace` by default. Keep this folder out of public repositories.

Codex requests use your account quota and can send prompts, source code and check results to the model service. Check what you share, especially before sending screenshots. Git worktrees share repository history. Only use projects you trust.

Both assistants use Codex in this preview. Antigravity detection reports the installed version only. Live previews, Docker trials and automatic checks support specific project layouts. Test the behavior you care about before applying changes.

## More

The [first-run walkthrough](docs/first-run.zh-CN.md) and [workflow guide](docs/workflows.zh-CN.md) are in Chinese. See [Contributing](CONTRIBUTING.md) for offline tests and how to report a problem. Agent Workspace is distributed under the [MIT License](LICENSE).
