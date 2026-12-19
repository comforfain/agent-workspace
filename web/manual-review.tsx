import {useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import type {Project} from './api';
import {readChatModelPreferences} from './chat-model-preferences';
import {ManualApproval, type RepairChoice} from './manual-approval';
import type {LaunchStep, ManualPlan} from './manual-launch';
import type {ManualModels} from './manual-request';
import {splitPreview} from './manual-task';
import {ProjectLocation} from './project-start';
import {method} from './work-plan';
import {Glyph} from './workspace-art';

const steps = {saving: '正在保存任务…', preparing: '正在准备两份项目副本…', starting: '正在启动助手…'};

export function ManualReview({project, payload, mode, active, back, choice, preparation, base, disabled, step, error,
  save, start, fromDiscussion, showChecks, repairChoice, savingProject}: {
  project: Project; payload: ManualPlan['payload']; mode: ManualPlan['mode']; active: boolean;
  back: () => void; choice: ReactNode; preparation: ReactNode; base?: ManualPlan['expectedBase'];
  disabled: boolean; step?: LaunchStep; error: string; save: (selection: ManualModels) => void; start: (body: unknown) => void;
  fromDiscussion?: boolean; showChecks?: boolean; repairChoice?: RepairChoice; savingProject?: boolean;
}) {
  const [models] = useState(readChatModelPreferences);
  const {description, preview} = splitPreview(payload.goal);
  // 读取当前显示的分工，不把另外两个隐藏面板的选项或启动确认带入保存操作。
  const selection = useRef<ManualModels>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const locked = disabled || savingProject || !base || !!step || !active;
  useLayoutEffect(() => {
    if (active) {
      heading.current?.focus({preventScroll:true});
      heading.current?.scrollIntoView({block:'start'});
    }
  }, [active]);
  return <section className="manual-review" aria-label="确认任务" hidden={!active}
    onKeyDownCapture={event => {
      if (event.key === 'Enter' && (event.repeat || event.ctrlKey || event.metaKey)) event.preventDefault();
    }}>
    <header>
      <h2 tabIndex={-1} ref={heading}>确认任务</h2>
      <button type="button" className="secondary" disabled={!!step || savingProject} onClick={back}>
        返回修改需求
      </button>
    </header>
    <section className="manual-summary">
      <ProjectLocation project={project}/>
      <details open={(fromDiscussion || showChecks || !!preview) && active || undefined}>
        <summary><strong>{payload.title}</strong><span>需求和检查要求<Glyph name="down"/></span></summary>
        <div tabIndex={0} role="region" aria-label="即将发送的内容">
          <p>{description}</p>
          <h3>怎么检查</h3>
          <p>{payload.acceptance}</p>
        </div>
      </details>
      {preview && <details className="preview-request">
        <summary>电脑网页预览 · {preview.label}<span>查看附加要求<Glyph name="down"/></span></summary>
        <p>{preview.text}</p>
      </details>}
    </section>
    {choice}
    {preparation}
    {base && <div className="manual-base">
      <Glyph name="layers"/>
      <div>确认开始后，从 <bdi>{base.branch}</bdi> 的版本 <bdi title={base.baseCommit}>{base.baseCommit.slice(0,7)}</bdi> 创建两份副本。
        {method(mode).scope}原项目不会自动改动。</div>
    </div>}
    {error && <p role="alert" className="warning">{error}</p>}
    {step && <p className="manual-status" role="status">{steps[step]}</p>}
    <ManualApproval mode={mode} modelRef={selection} chatModels={models} disabled={locked} busy={!!step} start={start} repairChoice={repairChoice}/>
    <footer>
      <span>当前标签页会记住分工和模型。仅保存时不建副本，不用 AI 额度。</span>
      <button type="button" className="secondary" onClick={() => {if (selection.current) save(selection.current);}} disabled={locked}>仅保存任务</button>
    </footer>
  </section>;
}
