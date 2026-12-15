import { useEffect, useId, useRef } from 'react';
import type { RunEvent, Session } from './api';
import { Glyph, ProjectArtwork } from './workspace-art';
import './chat-project.css';

export const starters = [
  {icon: 'tree', label: '梳理项目结构', prompt: '请梳理当前项目的目录结构、主要入口和模块之间的关系。'},
  {icon: 'doc', label: '阅读需求文档', prompt: '请查找项目的需求文档，总结产品目标、当前阶段和验收条件。'},
] as const;

export function Welcome({needsProject = false}: {needsProject?: boolean}) {
  return <div className="welcome">
    <div><h2>{needsProject ? '先添加一个项目' : '今天想做什么？'}</h2>
      <p>{needsProject ? '点「本地项目」旁的 +，粘贴文件夹路径。可以用已有程序的文件夹，也可以用新建的空文件夹。'
        : '直接提问不会改文件。想让 AI 动手，写下要求后点「修改项目」。'}</p>
    </div>
    <ProjectArtwork/>
  </div>;
}

// 切换会话时历史与草稿可能交错更新。只复制本会话里用户自己的需求，不拼接工具或助手输出。
export function projectRequest(prompt: string, projectId: string | undefined,
  session: Pick<Session, 'projectId' | 'id'> | undefined, events: RunEvent[]) {
  if (!projectId || (session && session.projectId !== projectId)) return '';
  if (prompt.trim()) return prompt;
  if (!session) return '';
  return events.findLast(item => item.sessionId === session.id && item.kind === 'user' && item.text.trim())?.text ?? '';
}

// 仅在明显的开发指令前询问用途。规则不授权执行，也不会将草稿交给模型判断。
export function needsProjectChoice(prompt: string) {
  const text = prompt.trim();
  const question = /[?？]|请问|怎么|如何|为何|为什么|怎样|能否|是否|什么|哪些|多久|多少|可不可以|能不能|[吗呢][。！\s]*$/u;
  const advice = /只读|思路|建议|方案|讨论|(?:只|仅|先)(?:要|做|需要|帮我)?(?:分析|解释|说说|看看|描述|规划)/u;
  const noChange = /(?:不要|别|不用|无需|禁止|不许|不必|不需要|不)(?:直接|实际|真的|动手|去|做任何)?(?:改|修改|写入|动|执行|实现)/u;
  if (!text || question.test(text) || advice.test(text) || noChange.test(text)) return false;
  const start = text.split(/[，,。！\n]/, 1)[0].slice(0, 140);
  const command = start.replace(/^(?:(?:我想|请你?|麻烦你?|帮我|帮忙|给我|现在|直接|立刻)\s*)+/u, '');
  const action = /^(?:(?:把|将|在|为|给|对).{1,50}?)?(?:重新设计|修改|改|重构|修好|修复|修正|解决|新增|增加|添加|加入|实现|开发|优化|调整|更新|重写|删除|移除|完善|搭建|创建|加一个|加上)/u;
  const target = /程序|项目|代码|文件|页面|主页|首页|网页|网站|软件|应用|系统|界面|功能|逻辑|登录|注册|接口|模块|组件|按钮|筛选|搜索|样式|布局|报错|错误|异常|缺陷|崩溃|闪退|测试|脚本|数据库|服务端|前端|后端|\b(?:bug|ui|api)\b|\.(?:[jt]sx?|vue|py|css|html|go|java|rs)\b/iu;
  return action.test(command) && target.test(command);
}

export function ProjectChoice({editProject, discuss, cancel, fromWorkspace}: {
  editProject: () => void; discuss: () => void; cancel: () => void; fromWorkspace: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const label = useId();
  const note = useId();
  // 焦点落在提示而非按钮上，长按回车不会顺便确认发送。
  useEffect(() => { ref.current?.focus(); }, []);
  return <div className="chat-choice" ref={ref} tabIndex={-1} role="group" aria-labelledby={label} aria-describedby={note}>
    <strong id={label}>要让 AI 修改{fromWorkspace ? '原' : ''}项目，还是先听听建议？</strong>
    <p id={note}>消息还没发送。选「修改项目」会先检查文件，你确认后才会写入。选「只读讨论」会立即发给 AI，占用账号额度，不改文件。</p>
    <div>
      <EditButton disabled={false} onClick={editProject}/>
      <button type="button" className="chat-discuss" onClick={discuss}>只读讨论</button>
      <button type="button" className="chat-revise" onClick={cancel}>返回编辑</button>
    </div>
  </div>;
}

function EditButton({disabled, onClick}: {disabled: boolean; onClick: () => void}) {
  return <button type="button" className="chat-edit" disabled={disabled} onClick={onClick}
    title="先检查项目，等你确认后再动手">
    <Glyph name="new"/>修改项目
  </button>;
}

export function ContinueInProject({disabled, editProject, hasDraft, hasRequest, fromWorkspace}: {
  disabled: boolean; editProject: () => void; hasDraft: boolean; hasRequest: boolean; fromWorkspace: boolean;
}) {
  const source = hasDraft ? '当前草稿' : hasRequest ? '上条需求' : '';
  return <div className="chat-edit-row">
    <span>{fromWorkspace ? '将从原项目新建任务' : '聊天不会改文件'}。{source && '点「修改项目」可带入' + source + '。'}</span>
    <EditButton disabled={disabled} onClick={editProject}/>
  </div>;
}

export function Shortcuts({fill, openTasks, editProject, disabled, hasDraft}: {
  fill: (value: string) => void; openTasks: () => void; editProject?: () => void; disabled: boolean; hasDraft?: boolean;
}) {
  return <nav className="starters" aria-label="常用操作">
    {starters.map(item => <button key={item.icon} type="button" title={item.prompt} disabled={disabled} onClick={() => fill(item.prompt)}>
      <Glyph name={item.icon}/>{item.label}
    </button>)}
    {editProject && <EditButton disabled={disabled} onClick={editProject}/>}
    <button type="button" disabled={disabled} onClick={openTasks}
      title={hasDraft ? '先看两位助手怎么分工。原会话草稿保留，确认后才会发送' : '让两位助手各做一版网页，先看计划再决定是否开始'}>
      <Glyph name="team"/>{hasDraft ? '带入草稿做网页' : '制作网页'}
      <span className="assistive">新建网页协作任务</span><Glyph name="arrow"/>
    </button>
  </nav>;
}
