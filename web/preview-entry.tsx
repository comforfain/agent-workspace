import { useEffect, useMemo, useState } from 'react';
import type { Competition } from '../server/competition-store';
import type { PreviewResponse } from '../shared/preview';
import { deferredPanel } from './deferred-panel';
import type { PreviewProps } from './preview';
import { matchesPreview } from './preview-match';
import { availableResults, ResultActions } from './result-actions';
import { taskReader, type TaskResource } from './task-resource';

export { matchesPreview };

const DeferredPreview = deferredPanel('网页预览', () => import('./preview').then(module => module.LoadedPreview));

export function hasWebChanges(competition: Competition, direct = false) {
  // 普通项目也会自动修复。改了两遍配置文件的任务无需展示空白网页预览。
  return competition.candidates.some(candidate => (!direct && candidate.executions.length > 1) ||
    candidate.executions.some(run => run.files.some(file =>
      /\.(?:html?|[jt]sx|css|png|jpe?g|webp|gif)$/i.test(file.path) && file.status !== 'deleted')));
}

export function WebPreview(props: PreviewProps) {
  const {competition, disabled} = props;
  const path = '/tasks/' + encodeURIComponent(competition.taskId) + '/preview';
  const [resource, setResource] = useState<TaskResource<PreviewResponse>>();
  const reader = useMemo(() => taskReader<PreviewResponse>(path,setResource),[path]);
  const current = resource?.path === path ? resource : undefined;
  const error = current?.error;
  const response = error ? undefined : current?.data ?? undefined;
  function refresh() {
    setResource(undefined);
    void reader.refresh();
  }
  useEffect(() => {
    void reader.start();
    return reader.stop;
  }, [reader]);
  // 和读取方案并行准备预览界面。只核对文件的任务无需下载网页试用和优化工具。
  useEffect(() => {
    if (!props.actionsOnly) DeferredPreview.preload();
  }, [props.actionsOnly]);
  const invalid = error || (current && !matchesPreview(competition, response));
  if (response && !invalid && !props.actionsOnly) return <DeferredPreview {...props} response={response} refresh={refresh}/>;
  const pending = !response && !invalid;
  return <>
    {props.unfinished?.(!props.actionsOnly)}
    {pending && <div className="task-actions preview-pending quiet" role="status">
      {props.actionsOnly ? '正在核对各版文件…' : '正在读取各方案的网页…'}
      <button type="button" className="secondary" disabled={disabled} onClick={refresh}>刷新预览</button>
    </div>}
    {invalid && <p className="warning" role="alert">
      {error || '方案已更新，请刷新预览。'}<button type="button" disabled={disabled} onClick={refresh}>刷新预览</button>
    </p>}
    {!pending && props.tools && <ResultActions {...props.tools} competition={competition} taskId={competition.taskId} disabled={disabled}
      reports={invalid ? undefined : response?.localReports} priorReports={invalid ? undefined : response?.priorReports}
      choices={response && !invalid ? availableResults(competition, response.items) : []}/>}
  </>;
}
