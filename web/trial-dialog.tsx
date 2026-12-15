import {useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {ProjectTrialJob} from '../shared/project-trial';
import type {ProjectRunDialog} from './project-run-dialog';
import {PreviewFrame, PreviewIcon} from './preview-frame';
import type {StaticPage} from './preview-document';
import {previewLabel} from './preview-stage';
import './preview.css';
import './trial.css';

type Props = {slot: string; page: StaticPage};

export function TrialScreen({slot, page, jobs}: Props & {jobs?: ProjectTrialJob[]}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'timeout'>('loading');
  const plan = page.trial!;
  function boot(doc: Document | null) {
    if (!doc) { setStatus('error'); return; }
    let cancelled = false;
    let stop: (() => void) | undefined;
    void import('./trial-session').then(({runTrial}) => {
      if (!cancelled) stop = runTrial(doc, plan, setStatus, jobs);
    }).catch(() => { if (!cancelled) setStatus('error'); });
    return () => { cancelled = true; stop?.(); };
  }
  if (status === 'timeout' || status === 'error') return <p className="trial-error" role="alert">
    {status === 'timeout' ? '页面一直没反应。' : '没能打开试用页面。'}
    {jobs ? '项目已经生成了任务，但列表没能显示。请点「停止并关闭」返回预览。'
      : '可以再试一次，或点「结束试用」返回预览。'}
  </p>;
  return <div className="trial-content" inert={status === 'loading' || undefined}>
    <PreviewFrame slot={slot} page={page} trial={boot} busy={status === 'loading'}/>
    {status === 'loading' && <div className="trial-loading" role="status">正在打开页面…</div>}
  </div>;
}

function TrialDialog({slot, page, close}: Props & {close: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [attempt, setAttempt] = useState(0);
  const plan = page.trial!;
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return createPortal(<dialog ref={dialog} className="preview-dialog trial-dialog"
    aria-label={previewLabel(slot) + ' · 试用网页'} onCancel={event => {event.preventDefault(); close();}}>
    <div className="trial-tools">
      <div><h2>{previewLabel(slot)} · {plan.jobsDemo ? '试试筛选' : '试用网页'}</h2>
        <p>{plan.jobsDemo ? '这里有 6 条示例任务。搜一下 demo-004，或同时选「已完成」和「上传实验」。'
          : '可以试试页面上的按钮和输入框。部分功能暂时用不了，请勿填写敏感信息。'}</p>
      </div>
      <button type="button" className="secondary" onClick={() => setAttempt(n => n + 1)}>
        <PreviewIcon name="refresh"/>{plan.jobsDemo ? '清空筛选' : '重新开始'}</button>
      <button type="button" className="primary" onClick={close}>结束试用</button>
    </div>
    <TrialScreen key={attempt} page={page} slot={slot}/>
    <p className="trial-detail"><PreviewIcon name="lock"/>{plan.jobsDemo
      ? '只用示例，不启动项目，不读取你的任务，也不会上传文件。关闭后会清空筛选条件。'
      : '只在这台电脑上试用，不联网、不改原文件。关闭后不会保留这次操作。'}</p>
  </dialog>, document.body);
}

export function TrialButton({slot, page, disabled}: Props & {disabled?: boolean}) {
  const [open, setOpen] = useState(false);
  const [ProjectDialog, setDialog] = useState<typeof ProjectRunDialog>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  if (!page.trial) return null;
  async function showProject() {
    setLoading(true);
    setError(false);
    try {
      const module = await import('./project-run-dialog');
      setDialog(() => module.ProjectRunDialog);
    } catch { setError(true); }
    finally { setLoading(false); }
  }
  return <>
    <button className={(page.projectTrial ? 'secondary' : 'primary') + ' trial-start'} type="button"
      aria-haspopup="dialog" disabled={disabled || loading}
      onClick={() => setOpen(true)}><PreviewIcon name="play"/>{page.trial.jobsDemo ? '试试筛选' : '试用网页'}</button>
    {page.projectTrial && <button className="primary trial-start" type="button" aria-haspopup="dialog"
      onClick={showProject} disabled={disabled || loading}>
      <PreviewIcon name="page"/>{loading ? '正在打开…' : error ? '没打开，再试一次' : '运行看看'}
    </button>}
    {ProjectDialog && page.projectTrial && <ProjectDialog slot={slot} page={page} target={page.projectTrial}
      key={page.projectTrial.taskId + page.projectTrial.snapshotHash} close={() => setDialog(undefined)}/>}
    {open && <TrialDialog page={page} slot={slot} close={() => setOpen(false)}/>}
  </>;
}
