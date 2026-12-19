import {useEffect, useRef, useState} from 'react';
import {notVerified, recommendChecks, type LocalReport} from '../shared/local-checks';
import type {ProjectTestReport, ProjectTestState} from '../shared/project-tests';
import type {PageTestReport, PageTestState} from '../shared/page-tests';
import {api} from './api';
import './project-tests.css';

type TestState = ProjectTestState | PageTestState;
type View<T extends TestState> = T | {status: 'checking' | 'offline' | 'stale' | 'starting'};
type Request<T> = (path: string, body: unknown, signal: AbortSignal) => Promise<T>;
const pending = (state: View<TestState>) => state.status === 'starting' || state.status === 'running';

function validReport(report?: ProjectTestReport) {
  return report && [report.total, report.files, report.failed, report.skipped].every(n => Number.isSafeInteger(n) && n >= 0)
    && report.total >= report.files && report.files > 0 && report.failed + report.skipped <= report.total
    && Number.isFinite(Date.parse(report.checkedAt));
}

function validPageReport(report?: PageTestReport) {
  return report && [report.progress, report.staleList].every(outcome => ['pass','fail','unknown'].includes(outcome))
    && Number.isFinite(Date.parse(report.checkedAt));
}

// 一次确认只发一次启动请求。即使回包丢失，也只能先查状态，不能自动重发。
function watchTests<T extends TestState>(path: string, hash: string, update: (state: View<T>) => void,
  valid: (state: T) => boolean, request: Request<T> = api<T>) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let state: View<T> = {status:'checking'};
  function publish(value: View<T>) { state = value; update(value); }
  async function load(start = false) {
    if (controller.signal.aborted || active) return;
    const planId = 'planId' in state && state.planId;
    if (start && (!planId || !['ready','done','error'].includes(state.status))) return;
    active = true;
    if (start) publish({status:'starting'});
    else if (!pending(state)) publish({status:'checking'});
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const value = await request(start ? path : path + '?snapshotHash=' + encodeURIComponent(hash),
        start ? {confirm:true, snapshotHash:hash, planId} : undefined, signal);
      if (controller.signal.aborted) return;
      if (value.snapshotHash !== hash) return publish({status:'stale'});
      if (!valid(value)) return publish({status:'offline'});
      publish(value);
      if (pending(value)) timer = setTimeout(() => void load(), 1500);
    } catch {
      if (!controller.signal.aborted) publish({status:'offline'});
    } finally { active = false; }
  }
  void load();
  return {
    confirm: () => void load(true),
    refresh: () => { if (!pending(state)) void load(); },
    stop: () => { clearTimeout(timer); controller.abort(); },
  };
}

export function watchProjectTests(path: string, hash: string, update: (state: View<ProjectTestState>) => void,
  request?: Request<ProjectTestState>) {
  return watchTests<ProjectTestState>(path, hash, update,
    s => Number.isSafeInteger(s.extra) && s.extra >= 0 && (s.status !== 'done' || !!validReport(s.report)), request);
}

export function watchPageTests(path: string, hash: string, update: (state: View<PageTestState>) => void,
  request?: Request<PageTestState>) {
  return watchTests<PageTestState>(path, hash, update, s => s.status !== 'done' || !!validPageReport(s.report), request);
}

type Controls = ReturnType<typeof watchTests>;
function useTests<T extends TestState>(path: string, hash: string | undefined,
  watch: (path:string, hash:string, update:(state:View<T>) => void) => Controls, revision: string) {
  const [view, setView] = useState<{path:string; hash:string; revision:string; state:View<T>}>();
  const watcher = useRef<Controls | undefined>(undefined);
  useEffect(() => {
    if (!path || !hash) { setView(undefined); return; }
    const current = watch(path, hash, state => setView({path, hash, revision, state}));
    watcher.current = current;
    return () => {
      current.stop();
      watcher.current = undefined;
    };
  }, [path, hash, watch, revision]);
  // 切换方案到下一次 effect 之间，不能拿旧版报告给新版背书。
  const state: View<T> = view && view.path === path && view.hash === hash && view.revision === revision
    ? view.state : {status:'checking'};
  return {state, busy: !!path && (state.status === 'checking' || pending(state)),
    confirm: () => watcher.current?.confirm(), refresh: () => watcher.current?.refresh()};
}

export function useProjectTests(base: string, slot: string | undefined, hash: string | undefined,
  python: boolean, javascript: boolean, onBusy: (value: boolean) => void, revision = '') {
  const path = (kind: string) => slot && hash ? base + '/' + kind + '/' + encodeURIComponent(slot) : '';
  const tests = useTests<ProjectTestState>(python ? path('project-tests') : '', hash, watchProjectTests, revision);
  const page = useTests<PageTestState>(javascript ? path('page-tests') : '', hash, watchPageTests, revision);
  // 刷新后两项检查可能同时恢复。最后一项结束时再释放操作按钮。
  const notify = useRef(onBusy);
  notify.current = onBusy;
  const running = pending(tests.state) || pending(page.state);
  useEffect(() => {
    if (!running) return;
    notify.current(true);
    return () => notify.current(false);
  }, [running]);
  return {tests, page:javascript && page.state.status !== 'none' ? page : undefined, busy:tests.busy || page.busy};
}

type PageView = View<PageTestState>;
type PageChecks = Pick<Controls, 'confirm' | 'refresh'> & {state:PageView};
export function pageOutcome(state?: PageView) {
  if (!state || state.status === 'none') return 'none';
  if (state.status !== 'done' || !state.report) return 'unchecked';
  const {progress, staleList} = state.report;
  if (progress === 'fail' || staleList === 'fail') return 'fail';
  return progress === 'pass' && staleList === 'pass' ? 'pass' : 'unknown';
}

type Props = {
  slot: string;
  embedded?: boolean;
  state?: View<ProjectTestState>;
  page?: PageChecks;
  inventoryUnknown?: boolean;
  missing: number;
  disabled: boolean;
  local?: LocalReport;
  caution?: boolean;
  applied?: boolean;
  confirm: () => void;
  refresh: () => void;
};

export function TestPermission({slot, extra, disabled, confirm, cancel}: Pick<Props,'slot'|'disabled'|'confirm'> & {
  extra:number; cancel: () => void;
}) {
  return <div className="project-test-permission">
    <strong>确认信任方案 {slot} 和这些测试文件吗？</strong>
    <p>本次会把方案 {slot} 和原项目里漏掉的 {extra} 个 Python 测试文件放进本机临时 Docker 容器。文件里可能有敏感信息，运行时方案里的代码能读到它们。</p>
    <p>只运行 Python unittest 测试，不运行 JavaScript 测试。容器断网，不挂载电脑上的文件夹。不会改原文件，不发给 AI。结束后会清除容器。</p>
    <div className="result-buttons">
      <button type="button" className="primary" disabled={disabled} onClick={confirm}>确认并补测</button>
      <button type="button" className="secondary" onClick={cancel}>取消</button>
    </div>
  </div>;
}

function verdict({local, applied, caution, slot, missing, state, page, inventoryUnknown}: Props,
  report: ProjectTestReport | undefined, extra: number) {
  const outcome = pageOutcome(page?.state);
  if (report?.failed) return 'Python 补测发现问题，建议先修复。';
  if (outcome === 'fail') return '网页脚本检查没通过，建议先修复。';
  if (local && notVerified(local)) return '工作台的检查还有问题，建议先处理。';
  if (caution) return 'B 对这版还有疑问，建议先看审查意见。';
  if (outcome === 'unknown') return '网页脚本有没测到的情况，建议先核实。';
  if (inventoryUnknown || report?.skipped || (report && extra !== missing)) return '还有没测到的地方，建议先核实。';
  if (state && !report) return outcome === 'pass' ? '网页脚本检查通过了，还要确认 Python 测试。' : '';
  if (outcome === 'unchecked') return report ? 'Python 测试通过了，网页脚本还没检查完。' : '';
  if (!report && outcome !== 'pass') return '';
  if (!local || local.slot !== slot || (state?.status === 'done' && local.snapshotHash !== state.snapshotHash) ||
      (page?.state.status === 'done' && local.snapshotHash !== page.state.snapshotHash) ||
      local.checks.some(item => item.status !== 'pass') || recommendChecks([local]).tone !== 'ok') {
    return '建议再试试改过的功能。';
  }
  const scope = report ? outcome === 'pass' ? '页面操作、Python 测试和网页脚本检查' : '试过的操作和 Python 测试'
    : '试过的操作和网页脚本检查';
  return scope + '都通过了，' + (applied ? '可以继续用。' : '建议使用方案 ' + slot + '。');
}

const pageLabels = {pass:'通过',fail:'没通过',unknown:'没测到'};
function PageChecksPanel({state, confirm, refresh, disabled}: PageChecks & {disabled: boolean}) {
  const report = state.status === 'done' ? state.report : undefined;
  const canStart = 'planId' in state && !!state.planId && ['ready','done','error'].includes(state.status);
  return <div className="project-test-main">
    <div>
      <strong>网页脚本检查 <small>JavaScript</small></strong>
      {state.status === 'checking' && <p>正在查看网页检查记录…</p>}
      {pending(state) && <p>正在模拟列表加载慢和旧结果晚到的情况…</p>}
      {state.status === 'stale' && <p>这版文件变了，请重新打开任务再检查。</p>}
      {state.status === 'offline' && <p>暂时查不到网页检查结果，重新查看不会重复运行。</p>}
      {(state.status === 'blocked' || state.status === 'error') &&
        <p>{state.message || '这次没能完成网页脚本检查。'}</p>}
      {report ? <>
        <div className="page-test-cases">
          <span>列表加载慢时仍能显示进度</span>
          <strong data-outcome={report.progress}>{pageLabels[report.progress]}</strong>
          <span>旧列表晚到时不会覆盖新结果</span>
          <strong data-outcome={report.staleList}>{pageLabels[report.staleList]}</strong>
        </div>
        <time dateTime={report.checkedAt}>{new Date(report.checkedAt).toLocaleString('zh-CN')}</time>
      </> : state.status === 'ready' && <p>用项目自带的脚本，检查列表慢时能否看到进度、旧列表会不会盖掉新结果。</p>}
      {canStart && <p>只在本机隔离运行，不联网、不改项目，不重跑 Python。</p>}
    </div>
    {canStart ? <button type="button" className="secondary" disabled={disabled} onClick={confirm}>
      {report ? '重新检查网页脚本' : '检查网页脚本'}</button>
      : !pending(state) && state.status !== 'checking' && state.status !== 'stale' &&
        <button type="button" className="secondary" disabled={disabled} onClick={refresh}>重新查看网页检查</button>}
  </div>;
}

export function ProjectTests(props: Props) {
  const {slot, state, disabled, confirm, refresh} = props;
  const [asking, ask] = useState(false);
  const page = props.page?.state.status === 'none' ? undefined : props.page;
  if (!state && !page) return null;
  const report = state?.status === 'done' ? state.report : undefined;
  const rerunnable = state?.status === 'ready' || state?.status === 'error' || !!report;
  const canRun = rerunnable && !!state && 'planId' in state && !!state.planId;
  const retry = state?.status === 'offline' || state?.status === 'blocked' || (rerunnable && !canRun);
  const extra = state && 'extra' in state ? state.extra : 0;
  const summary = !props.embedded && verdict(props, report, extra);
  return <section className="project-tests" aria-label={'方案 ' + slot + ' 的项目补测'}>
    {!props.embedded && <div role="status">
      <strong>项目补测 · 方案 {slot}</strong>
      {summary && <p className="project-test-verdict">{summary}</p>}
    </div>}
    {state && <div className="project-test-main">
      <div role="status">
        <strong>Python 测试</strong>
        {state.status === 'checking' && <p>正在查看补测记录…</p>}
        {state.status === 'ready' && <p>可带上漏掉的 {extra} 个文件，在本机运行项目自带的 Python 测试。</p>}
        {pending(state) && <p>正在本机运行 Python 测试…</p>}
        {state.status === 'stale' && <p>这版文件变了，请重新打开任务再补测。</p>}
        {state.status === 'offline' && <p>还没查到补测结果。请重新查看，不会重复运行。</p>}
        {(state.status === 'error' || state.status === 'blocked') &&
          <p>{state.message || '暂时没能完成补测。请检查本机 Docker 是否已启动。'}</p>}
        {report && <>
          <p className="project-test-counts">
            <span>{report.total - report.failed - report.skipped} 项通过</span>
            <span data-issue={!!report.failed}>{report.failed} 项没通过</span>
            <span data-issue={!!report.skipped}>{report.skipped} 项跳过</span>
          </p>
          <p>Python unittest 共 {report.files} 个测试文件，含补上的 {extra} 个。{!page && '未运行 JavaScript 测试。'}
            <time dateTime={report.checkedAt}>{new Date(report.checkedAt).toLocaleString('zh-CN')}</time></p>
        </>}
      </div>
      {retry && <button className="secondary" type="button" disabled={disabled} onClick={refresh}>重新查看</button>}
      {canRun && !asking && <button className="secondary" type="button" disabled={disabled} onClick={() => ask(true)}>
        {state.status === 'ready' ? '自动补测' : '重新补测'}</button>}
    </div>}
    {canRun && asking && <TestPermission slot={slot} extra={extra} disabled={disabled}
      cancel={() => ask(false)} confirm={() => {ask(false); confirm();}}/>}
    {page && <PageChecksPanel {...page} disabled={disabled || asking}/>}
  </section>;
}
