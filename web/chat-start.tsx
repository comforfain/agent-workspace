import { useId } from 'react';
import { Glyph, ProjectArtwork } from './workspace-art';
import { isTaskMode, type ChatMode } from './chat-task';
import { methodAdvice } from './method-advice';
import { method } from './work-plan';
import './chat-project.css';

export const starters = [
  {icon: 'tree', label: '梳理项目结构', prompt: '请梳理当前项目的目录结构、主要入口和模块之间的关系。'},
  {icon: 'doc', label: '阅读需求文档', prompt: '请查找项目的需求文档，总结产品目标、当前阶段和验收条件。'},
] as const;

const modes = [
  {id:'solo', name:'单人对话', icon:'chat', title:'想了解项目的哪一部分？', intro:'直接提问不会改文件。想改程序，写下需求后点「修改项目」。'},
  {id:'discussion', name:'双人讨论', icon:'discussion', title:'想一起讨论什么？', intro:'先听 A 的分析，再让 B 找遗漏、提建议。'},
  {id:'auto', name:'自动协作', icon:'tasks', title:'这次想让助手做什么？', intro:'写下需求，先看谁来做、怎么检查，再确认开始。'},
  {id:'pair', name:'双人协作', icon:'team', title:'这次想改哪里？', intro:'A 负责修改，B 检查有没有遗漏或影响原来的功能。'},
  {id:'compare', name:'并行竞技', icon:'layers', title:'想看看两种不同的做法？', intro:'把同一个需求交给 A 和 B，各做一版，你再比较和选择。'},
] as const;

export function Welcome({mode = 'solo'}: {mode?: ChatMode} = {}) {
  const item = modes.find(item => item.id === mode)!;
  return <div className="welcome">
    <div><h2>{item.title}</h2><p>{item.intro}</p></div>
    <ProjectArtwork/>
  </div>;
}

export function ChatModePicker({mode, disabled, select, inCopy, owner}: {
  mode: ChatMode; disabled: boolean; select: (mode: ChatMode) => void; inCopy: boolean; owner?: 'A' | 'B';
}) {
  return <>
    <div className="chat-modes" role="group" aria-label="选择工作方式">
      {modes.map(item => <button type="button" key={item.id} aria-pressed={item.id === mode}
        disabled={disabled || (item.id === 'discussion' && inCopy)}
        title={item.id === 'discussion' && inCopy ? '请从原项目打开会话，两位助手才能一起讨论' : item.intro}
        onClick={() => select(item.id)}><Glyph name={item.icon}/>{item.name}</button>)}
    </div>
    {mode !== 'solo' && <p className="chat-mode-note" role="status">
      {mode === 'discussion' && <>B 会看到你的问题和 A 本轮的回答。{owner && '只有 ' + owner + ' 会接着原对话。'}每轮最多调用 2 次，不改文件。</>}
      {isTaskMode(mode) && <>{inCopy && '将从原项目新建任务。'}{mode === 'auto' ? '在本机安排分工，不用 AI 额度。可以先调整模型和检查要求。'
        : mode === 'pair' ? 'A 修改，B 检查。' : '两人各用一份副本，独立完成。'}确认开始后才会调用助手。</>}
    </p>}
  </>;
}

export function AutoHint({goal, linked, canStartSolo}: {goal:string; linked:boolean; canStartSolo:boolean}) {
  const plan = goal.trim() && !linked ? methodAdvice(goal) : undefined;
  return <div className="auto-hint" role="status" aria-atomic="true">
    <strong><Glyph name="tasks"/>{linked ? '这条需求已建好任务' : plan ? '建议' + method(plan.mode).name : '按需求自动安排'}</strong>
    <span>{linked ? '打开已有任务，不会重复启动。' : plan?.mode === 'solo' && !canStartSolo
      ? '当前服务不支持单人修改，可以在安排里手动换分工。'
      : plan?.reason || '小改动交给 A，复杂改动请 B 复核，想看两版就分别做。'}</span>
  </div>;
}

export function ProjectChoice({editProject, discuss, fromWorkspace, linked, canDiscuss, name}: {
  editProject: () => void; discuss: () => void; fromWorkspace: boolean; linked: boolean; canDiscuss: boolean; name: string;
}) {
  const note = useId();
  // 提示随输入变化，不移动键盘焦点。只有明确点击「只提问」才会把这段话送给助手。
  return <div className="chat-choice" role="group" aria-label="处理修改需求">
    <div className="choice-copy">
      <strong role="status">{linked ? '这条需求已经建好任务' : '准备修改' + (fromWorkspace ? '原项目' : '') + '「' + name + '」'}</strong>
      <p id={note}>{linked ? '原消息还在，打开任务可以继续。' : '先核对需求，确认后才会动手。'}
        {canDiscuss && '点「只提问」会直接发给 AI，使用账号额度。'}</p>
    </div>
    <div className="choice-actions">
      {canDiscuss && <button type="button" className="chat-discuss" aria-describedby={note} onClick={discuss}>只提问</button>}
      <EditButton disabled={false} onClick={editProject} linked={linked}/>
    </div>
  </div>;
}

function EditButton({disabled, onClick, linked}: {disabled: boolean; onClick: () => void; linked?: boolean}) {
  return <button type="button" className="chat-edit" disabled={disabled} onClick={onClick}
    title={linked ? '打开已有任务，不会重复创建' : '在旁边核对需求，等你确认后再动手'}>
    <Glyph name={linked ? 'arrow' : 'new'}/>{linked ? '回到刚建的任务' : '修改项目'}
  </button>;
}

export function ContinueInProject({disabled, editProject, hasDraft, hasRequest, fromWorkspace, linked}: {
  disabled: boolean; editProject: () => void; hasDraft: boolean; hasRequest: boolean; fromWorkspace: boolean; linked?: boolean;
}) {
  const source = hasDraft ? '当前草稿' : hasRequest ? '上条需求' : '';
  return <div className="chat-edit-row">
    <span>{linked ? '这条需求已经建好任务。' :
      <>{fromWorkspace ? '将从原项目新建任务' : '聊天不会改文件'}。{source && '点「修改项目」可带入' + source + '。'}</>}</span>
    <EditButton disabled={disabled} onClick={editProject} linked={linked}/>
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
