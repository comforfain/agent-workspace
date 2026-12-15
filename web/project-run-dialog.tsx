import {useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {ProjectTrialTarget} from '../shared/project-trial';
import type {StaticPage} from './preview-document';
import {PreviewIcon} from './preview-frame';
import {previewLabel} from './preview-stage';
import {projectTrialClient, type ProjectTrialView} from './project-trial-client';
import {TrialScreen} from './trial-dialog';

type Props = {slot: string; page: StaticPage; target: ProjectTrialTarget; close: () => void};

export function ProjectRunDialog({slot, page, target, close}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<ProjectTrialView>({phase: 'confirm'});
  const client = useRef<ReturnType<typeof projectTrialClient>>(undefined);
  const {phase, run, warning} = view;
  // 版本标识是上层的组件 key。重新渲染同一个结果时继续使用原会话。
  useLayoutEffect(() => {
    const session = projectTrialClient(target, setView, close);
    client.current = session;
    const el = dialog.current!;
    el.showModal();
    window.addEventListener('pagehide', session.close);
    return () => {
      window.removeEventListener('pagehide', session.close);
      session.dispose();
      el.close();
    };
  }, []);
  const ready = phase === 'ready' && run && run.jobs.length > 0;
  function end() { client.current?.close(); }
  const label = previewLabel(slot) + ' · 运行看看';
  return createPortal(<dialog ref={dialog} className={'preview-dialog trial-dialog project-run' + (ready ? '' : ' compact')}
    aria-label={label} onCancel={event => { event.preventDefault(); end(); }}>
    {ready && run ? <>
      <div className="trial-tools">
        <div>
          <h2>{previewLabel(slot)} · 模拟数据已处理完</h2>
          <p role="status">项目生成了 {run.jobs.length} 条临时任务。可以按编号或状态筛选，关闭后会清空这些任务。</p>
        </div>
        {run.jobs.length < 3 && <button type="button" className="secondary" disabled={!!warning}
          onClick={() => client.current?.demo()}><PreviewIcon name="refresh"/>再运行一次</button>}
        <button type="button" className="primary" onClick={end}>停止并关闭</button>
      </div>
      {warning && <p role="alert" className="warning">{warning}</p>}
      <TrialScreen slot={slot} page={page} jobs={run.jobs} key={run.jobs.length}/>
      <p className="trial-detail"><PreviewIcon name="lock"/>离线运行 · 已用 {run.jobs.length} / 3 次
        {run.stats && ' · 本次检查 ' + run.stats.total_candidates + ' 条，复用已有结果 ' + run.stats.cache_hits +
          ' 条 · 联网请求 ' + run.stats.http_requests + ' 次'}
        {' · 最迟 ' + new Date(run.expiresAt).toLocaleTimeString('zh-CN', {hour12: false}) + ' 自动停止'}
      </p>
    </> : <>
      <h2>{label}</h2>
      {phase === 'confirm' ? <>
        <p>点「确认并运行」后，工作台会用模拟数据运行一份项目副本。每运行一次就生成一条任务，你可以直接试试筛选。</p>
        <p>项目不会联网、读取你的真实任务或修改原文件，也不会调用 AI。最多可运行 3 次，关闭窗口或满 5 分钟后自动停止，临时记录会清空。</p>
        <p className="project-run-requirement">请先在这台电脑上打开 Docker Desktop。</p>
        <div className="project-run-actions">
          <button type="button" className="secondary" onClick={end}>取消</button>
          <button type="button" className="primary" onClick={() => client.current?.start()}>确认并运行</button>
        </div>
      </> : <>
        <p role="status">{phase === 'starting' ? '正在检查文件，准备启动项目副本…'
          : phase === 'running' ? '项目正在处理模拟数据，完成后就能看到任务列表。'
          : phase === 'stopping' ? '正在停止项目，清空这次的临时记录…'
          : phase === 'stopped' ? '项目已停止，临时记录已清空。'
          : phase === 'unconfirmed' ? '关闭窗口后，项目可能还在运行。'
          : '这次运行没有顺利完成。'}</p>
        {warning && <p role="alert" className="warning">{warning}</p>}
        <div className="project-run-actions">
          {phase === 'unconfirmed' && <button type="button" className="secondary" onClick={close}>关闭窗口</button>}
          {(phase !== 'unconfirmed' || run) && <button type="button" className="secondary"
            disabled={phase === 'stopping'} onClick={end}>
            {phase === 'stopping' ? '正在停止…' : phase === 'failed' || phase === 'stopped' ? '返回预览'
              : phase === 'unconfirmed' ? '再次尝试停止' : '取消运行'}
          </button>}
        </div>
      </>}
    </>}
  </dialog>, document.body);
}
