import {useCallback, useEffect, useId, useRef, useState} from 'react';
import type {ProjectPreparation} from '../shared/project-preparation';
import type {SetupResult} from '../shared/project-profile';
import {api, type Project} from './api';
import {Glyph} from './workspace-art';
import {TestCoverage} from './test-coverage';
import './project-ready.css';

type Check = {
  plan?: ProjectPreparation;
  saving?: boolean;
  saved?: boolean;
  settingUp?: boolean;
  setupMessage?: string;
  error?: string;
};

const options = {
  empty: {title: '从空文件夹开始', action: '确认并保存初始版本'},
  initial: {title: '先把现有程序保存为第一个版本', action: '确认并保存初始版本'},
  changes: {title: '先保存当前改动', action: '确认并保存当前版本'},
};

function canSave(plan: ProjectPreparation) {
  return (plan.kind === 'empty' || plan.kind === 'initial' || plan.kind === 'changes')
    && typeof plan.token === 'string' && !!plan.token.trim();
}

function FileList({title, files, deleted}: {title: string; files: string[]; deleted?: string[]}) {
  if (!files.length) return null;
  const removed = new Set(deleted);
  return <details>
    <summary>{title} {files.length} 项<Glyph name="down"/></summary>
    <ul aria-label={title} tabIndex={0}>{files.map(file => <li key={file}>
      {removed.has(file) && <span className="project-ready-deleted">已删除</span>}<bdi>{file}</bdi>
    </li>)}</ul>
  </details>;
}

type Props = Check & {project: Project; refresh: () => void; confirm: () => void};

export function ProjectReadyPanel({project, plan, error, saving, saved, settingUp, refresh, confirm}: Props) {
  const scope = useId();
  if (plan?.kind === 'ready') return <>
    {saved && <p className="project-ready-status" role="status"><Glyph name="check"/>本地版本已保存，可以继续了。</p>}
    <TestCoverage inventory={plan.testInventory} refresh={settingUp ? undefined : refresh}/>
  </>;
  if (!plan && !error) return <p className="project-ready-status" role="status">正在检查项目文件…</p>;
  const option = plan && plan.kind !== 'blocked' && canSave(plan) ? options[plan.kind] : undefined;
  return <section className="project-ready" aria-label="准备项目" data-blocked={!option} aria-busy={!!saving}>
    <strong><Glyph name="folder"/>{option?.title ?? '还不能开始，请先看下面的提示'}</strong>
    <div id={scope}>
      <p className="project-ready-path"><bdi>{project.path}</bdi>{plan?.branch && <> · 分支 <bdi>{plan.branch}</bdi></>}</p>
      {error ? <p role="alert">{error}</p> : plan && <>
        <p>{plan.message}</p>
        <FileList title="本次保存" files={plan.files} deleted={plan.deleted}/>
        {option && !!plan.deleted?.length && <p className="project-ready-deleted">
          清单中有 {plan.deleted.length} 项之前已经删除。这里只记录这次变化，不会再删除文件。
        </p>}
        <FileList title="本次不保存" files={plan.excluded}/>
        {option && !!plan.excluded.length && <p>这些文件会留在电脑上。工作台会把它们写入本机忽略规则，避免以后误存进项目版本。</p>}
        {option && <TestCoverage inventory={plan.testInventory}/>}
        {option && <p className="project-ready-scope">
          {plan.kind !== 'empty' && '请先展开清单，确认里面没有密钥或私人资料。'}
          {plan.kind === 'changes' ? '确认后会把清单里的改动提交到本机 Git，包括已暂存的改动。'
            : '确认后会在这个文件夹里建立本地 Git 版本记录。'}
          这一步不会上传文件，也不会调用模型。
        </p>}
      </>}
    </div>
    <div className="project-ready-actions">
      {option && <button type="button" className="project-ready-confirm" aria-describedby={scope}
        disabled={saving || settingUp} onClick={confirm}>{saving ? '正在保存…' : option.action}</button>}
      <button type="button" disabled={saving || settingUp} onClick={refresh}>重新检查</button>
    </div>
  </section>;
}

export function useProjectReady(project: Project, enabled: boolean) {
  const owner = JSON.stringify([project.id, project.path]);
  const path = '/projects/' + encodeURIComponent(project.id) + '/preparation';
  const [state, setState] = useState<Check & {owner: string}>();
  const pending = useRef<AbortController | null>(null);
  const offered = useRef<ProjectPreparation | null>(null);
  const setupOffer = useRef<ProjectPreparation | null>(null);
  const current = state?.owner === owner ? state : undefined;

  const request = useCallback(async (previous?: ProjectPreparation, setupMessage?: string) => {
    // 只允许确认最近一次显示的清单，即使旧按钮尚未卸载也不能再次发起写入。
    if (!enabled || pending.current || (previous && previous !== offered.current)) return;
    offered.current = null;
    setupOffer.current = null;
    const controller = new AbortController();
    pending.current = controller;
    setState({owner, plan: previous, saving: !!previous});
    try {
      const body = previous ? {confirm: true, token: previous.token} : undefined;
      // 只读检查超时后可以重新检查，保存版本时不因读超时中断写入。
      const signal = previous ? controller.signal : AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const plan = await api<ProjectPreparation>(path, body, signal);
      if (controller.signal.aborted) return;
      if (!plan || !['ready', 'empty', 'initial', 'changes', 'blocked'].includes(plan.kind) ||
          ![plan.files, plan.excluded, plan.deleted ?? []].every(paths => Array.isArray(paths) &&
            paths.every(file => typeof file === 'string')) || typeof plan.message !== 'string' ||
          (plan.branch !== undefined && typeof plan.branch !== 'string')) {
        throw new Error('未能读取项目检查结果，请重新检查。');
      }
      if (canSave(plan)) offered.current = plan;
      if (plan.profile?.environment?.setup?.kind === 'start-docker') setupOffer.current = plan;
      setState({owner, plan, saved: !!previous && plan.kind === 'ready', setupMessage});
    } catch (err) {
      if (controller.signal.aborted) return;
      // 写入可能已经成功。丢弃旧凭证，只允许重新读取项目状态，不重放确认。
      const error = !previous && err instanceof Error && err.name === 'TimeoutError' ? '检查项目文件超时，请重新检查。'
        : err instanceof Error && !(err instanceof TypeError) && err.message.trim() ? err.message :
        previous ? '未收到保存结果。请恢复连接后重新检查项目。' : '无法连接本地工作台，请稍后重新检查。';
      setState({owner, error});
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }, [enabled, owner, path]);

  useEffect(() => {
    if (enabled) void request();
    else setState(undefined);
    return () => {
      pending.current?.abort();
      pending.current = null;
      offered.current = null;
      setupOffer.current = null;
    };
  }, [enabled, request]);

  const refresh = useCallback(() => { void request(); }, [request]);
  const settingUp = !!current?.settingUp;
  const ready = enabled && current?.plan?.kind === 'ready' && !settingUp;
  const busy = enabled && (settingUp || !!current?.saving || (!current?.plan && !current?.error));
  const panel = enabled ? <ProjectReadyPanel key={owner} {...current} project={project} refresh={refresh}
    confirm={() => { if (current?.plan) void request(current.plan); }}/> : null;
  const plan = current?.plan;
  async function start() {
    const action = plan?.profile?.environment?.setup;
    if (!enabled || !plan || plan !== setupOffer.current || pending.current || action?.kind !== 'start-docker') return;
    setupOffer.current = null;
    offered.current = null;
    const controller = new AbortController();
    pending.current = controller;
    setState({owner, plan, settingUp: true});
    let message: string;
    try {
      const {outcome} = await api<SetupResult>('/projects/' + encodeURIComponent(project.id) + '/environment/start-docker',
        {confirmStartDocker: true, token: action.token}, controller.signal);
      message = outcome === 'ready' ? '已连上 Docker，找到了试用需要的 Python 镜像。'
        : outcome === 'no-image' ? 'Docker 已连接，还缺合适的 Python 镜像。工作台没有下载任何文件。'
        : outcome === 'timeout' ? '等待了一分钟，暂时没连上 Docker。可以先写需求，稍后再检查。'
        : '还没确认 Docker 是否可用，请查看电脑上的提示。';
    } catch (error) {
      message = error instanceof Error && !(error instanceof TypeError) ? error.message :
        '连接中断，请重新检查。工作台不会重复启动 Docker。';
    }
    // 状态可能已改变。只刷新准备清单，绝不重放启动和保存请求。
    if (controller.signal.aborted || pending.current !== controller) return;
    pending.current = null;
    void request(undefined,message);
  }
  function cancel() {
    if (!settingUp || !pending.current) return;
    pending.current.abort();
    pending.current = null;
    void request(undefined,'已停止等待。工作台不会关闭 Docker Desktop。');
  }
  // 已有准备清单或测试遗漏提示的项目，沿用那里的重新检查按钮。
  const profileRefresh = ready && (!plan?.testInventory || plan.testInventory.status === 'complete') ? refresh : undefined;
  const setup = {running: settingUp, message: current?.setupMessage, start, cancel};
  const base = ready && plan?.branch && plan.baseCommit ? {branch: plan.branch, baseCommit: plan.baseCommit} : undefined;
  return {ready, base, panel, refresh, busy, saving: !!current?.saving || settingUp,
    profile: plan?.kind === 'blocked' ? undefined : plan?.profile, profileRefresh, setup};
}
