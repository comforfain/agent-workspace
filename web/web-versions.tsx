import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentSelection } from '../shared/agents';
import type { AutomaticCheck } from '../shared/automatic';
import type { LayoutIssue, LayoutReport, LayoutScreens } from '../shared/layout';
import type { PreviewItem, PreviewSource } from '../shared/preview';
import type { Recommendation } from '../shared/visual';
import type { WebIteration, WebVersions } from '../shared/web-versions';
import { AgentPicker, ModelHint, modelLabel, useAssignment } from './agents';
import { api } from './api';
import { taskReader, type TaskResource } from './task-resource';
import { iterationComparison, useComparison } from './preview-comparison';
import { History, RequestSummary } from './iteration-history';
import { action, observations } from './interaction-results';
import { ExportControl } from './export-control';
import { IterationEditor, useIterationDraft } from './iteration-editor';
import { draftKey, receivedIteration, splitRequest } from './iteration-draft';
import { PickDialog, PickIteration, PickPage } from './pick-dialog';
import type { ComponentView } from './component-preview';
import { inProgress, label, labels, originals, usable } from './iteration-state';
import { Glyph } from './workspace-art';
import './automatic-start.css';
import './web-versions.css';

const errorMessage = (error: unknown) => error instanceof Error ? error.message : '暂时无法读取版本，请重试。';
type Reply = {versions: WebVersions};
type Change = {action: 'adopt'; choice: string} | {action: 'cancel'; iterationId: string} |
  {action: 'layout'; baseId: string; iterationId?: string} |
  ({action: 'improve'; baseId: string; assignment: AgentSelection} & ({request: string} | {layoutFingerprint: string}));
type Pending = Change['action'] | 'automatic';
type Inspection = {revision: number; baseId: string; iterationId?: string; report: LayoutReport};
type Pair = (items: PreviewSource[], refresh: () => void, adopted?: string, preferred?: string) => ReactNode;

function LayoutImprovement({baseId, name, locked, starting, send, report}: {
  baseId: string; name: string; locked: boolean; starting: boolean; send: (change: Change) => void; report: LayoutReport;
}) {
  const selection = useAssignment();
  const consent = useId();
  const ready = !locked && selection.allowed && !!report.suggestion && !!report.fingerprint;
  return <div className="task-form version-form">
    <p className="layout-suggestion">{report.suggestion}</p>
    <details className="automatic-models">
      <summary><span>调整模型</span><span>{modelLabel(selection)}</span></summary>
      <AgentPicker slot="自动优化" selection={selection} busy={locked}/>
      <ModelHint/>
    </details>
    {!selection.allowed && <p className="warning" role="alert">请在「调整模型」里选择支持写入和停止的模型。</p>}
    <div className="automatic-consent">
      <div id={consent}>
        <p>向所选模型发送任务目标、检查标准、{name}的预览源码和上述建议，使用一次账号配额。请留意敏感信息。</p>
        <p>在独立工作区生成新版，本机复查交互和排版。不发送截图，不自动重试或采纳。</p>
      </div>
      <button type="button" className="primary" disabled={!ready} aria-describedby={consent} onClick={() => {
        if (ready) send({action: 'improve', baseId, assignment: selection.value, layoutFingerprint: report.fingerprint});
      }}>{starting ? '正在启动…' : '确认自动优化一次'}</button>
    </div>
  </div>;
}

function LayoutResult({report}: {report: LayoutReport}) {
  const reasons = report.reasons.map((reason, i) => <li key={i}>{reason}</li>);
  return <div className="layout-result" data-verdict={report.verdict} role="status">
    <strong>{report.summary}</strong>
    {!!reasons.length && <ul>{reasons.slice(0, 2)}</ul>}
    {reasons.length > 2 && <details>
      <summary>其余 {reasons.length - 2} 条检查结果</summary>
      <ul>{reasons.slice(2)}</ul>
    </details>}
  </div>;
}

function proposalReason(report?: LayoutReport) {
  if (!report?.after) return '暂无排版对比结果，可在「查看检查依据」中重新检查。';
  // 复查结论不明确时，单独列出一项改善可能误导选择。
  if (report.verdict === 'uncertain') return report.summary + '。';
  return report.reasons[0] ?? report.summary;
}

const layoutIssue: Record<LayoutIssue['kind'], string> = {
  clipped: '内容跨过首屏底边', overflow: '内容超出屏幕宽度', orphan: '标题末行只剩一个字',
  small: '文字偏小', contrast: '文字与背景对比偏低',
};

// 没观察到变化不等于操作失败。只提示具体需要手动确认的步骤，详细结果仍在原处。
function adoptedReview(check?: AutomaticCheck, screen?: LayoutScreens, layoutRisk?: string, layoutError?: string) {
  const trial = check?.trials.find(item => item.outcome === 'unchanged' || item.outcome === 'input-only' || item.outcome === 'skipped');
  const interaction = trial ? (trial.outcome === 'skipped' ? '本机跳过了「' + action(trial) + '」。'
    : '本机试用时，' + action(trial) + '后' + observations[trial.outcome] + '。') : '';
  const issue = screen?.desktop?.issues.find(item => item.count > 0 && Object.hasOwn(layoutIssue, item.kind));
  const layout = issue ? '电脑首屏有 ' + issue.count + ' 处' + layoutIssue[issue.kind] + '。' : layoutRisk;
  if (layoutError) return interaction + '首屏复查未完成。可展开「首屏排版检查」重试。';
  if (interaction || layout) return interaction + (layout ?? '') + '点「试用网页」，确认实际效果。';
}

function AdoptionChoices({versions, choices, preferred, locked, saving, adopt, children}: {
  versions: WebVersions; choices: string[]; preferred?: string | null; locked: boolean; saving: boolean;
  adopt: (id: string) => void; children?: ReactNode;
}) {
  const note = useId();
  const ordered = choices.toSorted((a, b) => Number(b === preferred) - Number(a === preferred));
  return <div className="version-adoption">
    <div className="version-actions">
      {ordered.map(id => <button type="button" key={id} aria-describedby={note}
        className={id === preferred ? 'primary' : 'secondary'} disabled={locked}
        onClick={() => adopt(id)}>采纳{label(versions, id)}</button>)}
      {children}
    </div>
    <p id={note} role="status">
      <strong>{saving ? '正在保存选择…' : '尚未采纳。'}</strong>
      只在本任务保存选择，不合并到原项目。采纳后可以用一句话继续改。
    </p>
  </div>;
}

function VersionComparison({path, iteration, adopted, preferAfter, renderPair, originalPages}: {
  path: string; iteration: WebIteration; adopted?: string; preferAfter?: boolean; renderPair: Pair; originalPages: PreviewItem[];
}) {
  const {id, baseId, number} = iteration;
  const request = useMemo(() => iterationComparison(path, id, baseId, number, originalPages), [path, id, baseId, number, originalPages]);
  const {items, error, refreshing, refresh} = useComparison(request);
  const selected = adopted === id ? items?.[1].slot : adopted === baseId ? items?.[0].slot : undefined;
  // 窄屏先展示建议试用的一版，只有用户保存过的选择才标记为已采纳。
  const preferred = preferAfter === undefined ? undefined : items?.[preferAfter ? 1 : 0].slot;
  return <>
    {error ? <p role="alert" className="warning">{error} {items && '下方保留上次读取的页面。'}
      <button type="button" className="secondary" onClick={refresh}>重新读取对比</button></p>
      : (!items || refreshing) && <p role="status" className="quiet iteration-loading">正在读取优化前后的页面…</p>}
    {items && renderPair(items, refresh, selected, preferred)}
  </>;
}

export function confirmedWebChoice({revision, adopted, proposed, iterations}: WebVersions) {
  return Number.isSafeInteger(revision) && revision > 0 && !proposed && !!adopted && (originals.includes(adopted) ||
    iterations.some(item => item.id === adopted && !!item.finishedAt && item.check?.slot === '优化 ' + item.number && usable(item)));
}

// 版本轮询和写入断线后的核对都只读一次。外层取消会结束读取，单次超时不会中断后续轮询。
export async function readWebVersions(path: string, signal: AbortSignal, previous?: Pick<WebVersions, 'revision' | 'adopted'>) {
  signal.throwIfAborted();
  let result: TaskResource<Reply> | undefined;
  const reader = taskReader<Reply>(path, value => { result = value; });
  signal.addEventListener('abort', reader.stop, {once: true});
  try {
    await reader.start();
    signal.throwIfAborted();
    if (result?.error) throw new Error(result.error);
    const versions = result?.data?.versions;
    // 采纳会递增版本号，同一版本号下不能悄悄切换导出和继续优化的目标。
    if (!versions || !Number.isSafeInteger(versions.revision) || versions.revision < (previous?.revision ?? 0) ||
      (versions.revision === previous?.revision && versions.adopted !== previous.adopted) || !Array.isArray(versions.iterations) ||
      (versions.adopted !== undefined && !confirmedWebChoice(versions))) throw new Error('无法核对当前网页版本。');
    return versions;
  } finally {
    signal.removeEventListener('abort', reader.stop);
    reader.stop();
  }
}

export function VersionWorkspace({taskId, title, competitionId, version, initial, recommended, disabled, onBusy, originalPages, originalChecks, originalLayouts, originalFrame, onWebSelection,
  renderAdvice, renderOriginals, renderPair}: {
  taskId: string; title?: string; competitionId: string; version: string; initial: WebVersions; originalPages: PreviewItem[];
  originalChecks?: AutomaticCheck[]; originalLayouts?: Recommendation['layouts'];
  recommended?: string | null;
  onWebSelection?: (taskId?: string) => void;
  originalFrame?: (slot: string) => ComponentView | undefined;
  disabled: boolean; onBusy: (value: boolean) => void; renderAdvice: (locked: boolean, embedded?: boolean) => ReactNode;
  renderOriginals: (locked: boolean, adopted?: string) => ReactNode; renderPair: Pair;
}) {
  const path = '/tasks/' + encodeURIComponent(taskId) + '/preview/versions';
  const [versions, setVersions] = useState(initial);
  const [pending, setPending] = useState<Pending>();
  const [inspection, setInspection] = useState<Inspection>();
  const [error, setError] = useState('');
  const [syncError, setSyncError] = useState('');
  const [view, setView] = useState<string>();
  const [picking, setPicking] = useState<string>();
  const mutation = useRef<AbortController | null>(null);
  const preview = useRef<HTMLDivElement>(null);
  const conclusion = useRef<HTMLElement>(null);
  const choices = useRef<HTMLElement>(null);
  const refreshStatus = useRef<() => Promise<boolean>>(undefined);
  const [retrying, setRetrying] = useState(false);
  const reconcile = useRef<(value: WebVersions) => void>(undefined);
  const {adopted, proposed, iterations} = versions;
  // 只采用当前版本面板已读回的选择。切换预览、读取失败或面板卸载时恢复原提醒。
  const versionProblem = syncError || (adopted && !confirmedWebChoice(versions) ? '无法核对当前采纳的版本。' : '');
  const confirmed = !versionProblem && !error && pending !== 'adopt' && !!adopted;
  useLayoutEffect(() => {
    if (!onWebSelection || !confirmed) return;
    onWebSelection(taskId);
    return () => onWebSelection(undefined);
  }, [taskId, competitionId, version, confirmed, onWebSelection]);
  const draft = useIterationDraft(draftKey(taskId, competitionId, version, adopted ?? ''));
  const latest = iterations.at(-1);
  const running = iterations.find(inProgress);
  const recent = latest && usable(latest) && (latest.baseId === adopted || latest.id === adopted) ? latest.id : adopted;
  const selected = iterations.find(item => item.id === (view ?? recent) && usable(item));
  const comparison = selected && selected.baseId === adopted && selected.id !== adopted ? selected : undefined;
  // 采纳记录或预览对象变化后，不再沿用旧的建议和确认信息。
  const adoptedInspection = inspection && inspection.revision === versions.revision && inspection.baseId === adopted ? inspection : undefined;
  const inspected = adoptedInspection && adoptedInspection.iterationId === comparison?.id ? adoptedInspection.report : undefined;
  const report = inspected ?? comparison?.layout;
  const holding = !!pending || !!running;
  const locked = holding || disabled || !!versionProblem;
  useEffect(() => {
    if (locked || adopted !== picking) setPicking(undefined);
  }, [locked, adopted, picking]);
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    if (!holding) return;
    onBusy(true);
    return () => onBusy(false);
  }, [holding, onBusy]);

  function sync(value: WebVersions) {
    setVersions(value);
    setSyncError('');
    reconcile.current?.(value);
    reconcile.current = undefined;
  }

  // 全程只轮询版本元数据，不要重建预览实例。新操作会立即作废在途的读取。
  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let reading: Promise<boolean> | undefined;
    function refresh() {
      if (reading) return reading;
      if (mutation.current || controller.signal.aborted) return Promise.resolve(false);
      window.clearTimeout(timer);
      reading = readWebVersions(path, controller.signal, versions).then(value => {
        if (controller.signal.aborted || mutation.current) return false;
        sync(value);
        return true;
      }).catch(reason => {
        if (!controller.signal.aborted && !mutation.current) setSyncError(errorMessage(reason));
        return false;
      }).finally(() => {
        reading = undefined;
        if (!controller.signal.aborted && running) timer = window.setTimeout(refresh, 1600);
      });
      return reading;
    }
    refreshStatus.current = refresh;
    if (running) timer = window.setTimeout(refresh, 1200);
    window.addEventListener('focus', refresh);
    return () => {
      refreshStatus.current = undefined;
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [pending, running?.id, path, versions.revision, adopted]);

  async function send(change: Change) {
    if (mutation.current || (change.action !== 'cancel' && locked)) return;
    if (change.action === 'improve' && change.baseId !== adopted) return;
    const controller = new AbortController();
    mutation.current = controller;
    setPending('layoutFingerprint' in change ? 'automatic' : change.action);
    setError('');
    const target = {competitionId, expectedVersion: version, revision: versions.revision};
    try {
      if (change.action === 'layout') {
        setInspection(undefined);
        const {baseId, iterationId} = change;
        const result = await api<{report: LayoutReport; versions?: WebVersions}>(path + '/layout',
          {...target, baseId, iterationId}, controller.signal);
        if (!controller.signal.aborted) {
          if (result.versions) setVersions(result.versions);
          else setInspection({revision: target.revision, baseId, iterationId, report: result.report});
          setSyncError('');
        }
        return;
      }
      const payload = change.action === 'cancel' ? {iterationId: change.iterationId}
        : change.action === 'adopt' ? {...target, choice: change.choice}
        : {...target, baseId: change.baseId, assignment: change.assignment, confirmWrite: true, confirmCheck: true,
          ...('layoutFingerprint' in change ? {layoutFingerprint: change.layoutFingerprint} : {request: change.request})};
      if (change.action === 'improve' && 'request' in change) {
        // 即使回执遗失，也只读回新记录。确认本轮要求已入库后再清空对应草稿。
        reconcile.current = value => {
          const item = receivedIteration(value, iterations.length, change.baseId, change.request);
          if (!item) return;
          draft.change('');
          draft.select();
          setError('');
          setInspection(undefined);
          setView(undefined);
        };
      }
      const result = await api<Reply>(path + '/' + change.action, payload, controller.signal);
      if (controller.signal.aborted) return;
      sync(result.versions);
      setInspection(undefined);
      if (change.action === 'adopt') {
        setView(change.choice);
        if (result.versions.adopted === change.choice) requestAnimationFrame(() => jumpTo(conclusion.current));
      }
      if (change.action === 'improve') setView(undefined);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if ('layoutFingerprint' in change) setInspection(undefined);
      setError(errorMessage(reason));
      // 写请求断线时可能已经受理。仅重新获取服务端记录，绝不自动补发。
      try {
        const value = await readWebVersions(path, controller.signal, versions);
        if (!controller.signal.aborted) sync(value);
      } catch (reason) { if (!controller.signal.aborted) setSyncError(errorMessage(reason)); }
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setPending(undefined);
    }
  }

  const adopt = (choice: string) => void send({action: 'adopt', choice});
  function jumpTo(node: HTMLElement | null) {
    node?.focus({preventScroll: true});
    node?.scrollIntoView({block: 'start'});
  }
  function switchComparison(next: string) {
    setView(next);
    requestAnimationFrame(() => jumpTo(conclusion.current));
  }
  const chooseLink = <button type="button" className="choice-jump" onClick={() => jumpTo(choices.current)}>
    去选版本<Glyph name="down"/>
  </button>;
  const status = <>
    {error && <p className="warning" role="alert">{error}</p>}
    {versionProblem && <p className="warning" role="alert">无法更新版本状态。{versionProblem} 重新读取不会再次提交修改。
      <button type="button" disabled={!!pending || retrying} onClick={async () => {
        setRetrying(true);
        try { await refreshStatus.current?.(); } finally { setRetrying(false); }
      }}>{retrying ? '正在核对…' : '重新读取状态'}</button>
    </p>}
  </>;
  // 自动优化的起点只是推荐。用户选定之前既不显示“已采纳”，也不开放下一次优化。
  if (!adopted && proposed && latest?.baseId === proposed && usable(latest) && view !== '') {
    const layout = latest.layoutError ? undefined : latest.layout;
    const better = layout?.verdict === 'better' && !!layout.after;
    const base = label(versions, proposed);
    const improved = label(versions, latest.id);
    const changed = recommended !== proposed;
    const lead = changed ? '对比' + base + ' 和' + improved : '建议先看' + (better ? improved : base);
    return <>
      <section className="version-current proposal" aria-label="完整协作结果" ref={conclusion} tabIndex={-1}>
        <div className="proposal-lead" role="status">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m10 3 2.3 6.6L19 12l-6.7 2.4L10 21l-2.4-6.6L1 12l6.6-2.4zM20 2v6m-3-3h6"/>
          </svg>
          <h3>{lead}</h3>
          {chooseLink}
        </div>
        <p className="proposal-summary">{improved} 基于{base}。{!changed && 'AI 在原始三版中推荐了' + base + '。'}
          {layout?.after && '本机排版复查显示，'}{proposalReason(layout)}</p>
        <p className="preview-note">还没选定网页。选定后只保存在这条任务里，原项目不会改变。</p>
        {latest.layoutError && <p className="warning" role="alert">{latest.layoutError}</p>}
      </section>
      <section className="version-compare" aria-label="优化版本对比">
        <VersionComparison key={latest.id} path={path} iteration={latest} renderPair={renderPair} originalPages={originalPages}
          preferAfter={changed ? undefined : better}/>
      </section>
      <section className="choice-panel" aria-label="选定网页版本" ref={choices} tabIndex={-1}>
        <AdoptionChoices versions={versions} choices={[proposed, latest.id]}
          preferred={changed ? undefined : better ? latest.id : proposed} locked={locked} saving={pending === 'adopt'} adopt={adopt}>
          <button type="button" className="proposal-link" disabled={locked} onClick={() => switchComparison('')}>查看原始三版</button>
        </AdoptionChoices>
        <div className="proposal-details">
          <details className="proposal-evidence">
            <summary>查看检查依据</summary>
            <p>{improved} 已通过本机交互抽查。</p>
            {layout && <LayoutResult report={layout}/>}
            <button type="button" className="secondary" disabled={locked}
              onClick={() => void send({action: 'layout', baseId: proposed, iterationId: latest.id})}>
              {pending === 'layout' ? '正在本机检查…' : '重新检查排版'}
            </button>
            <span>只在本机检查，不调用模型</span>
          </details>
          <details className="version-advice">
            <summary>{recommended ? 'AI 推荐方案 ' + recommended + ' 的理由' : '查看三版评审'}</summary>
            {renderAdvice(locked, true)}
          </details>
        </div>
        {status}
      </section>
      <History versions={versions} disabled={locked} adopt={adopt} view={switchComparison} visible={latest.id}/>
    </>;
  }
  if (!adopted) return <>
    <section className="versions-pick" aria-label="网页评审" ref={conclusion} tabIndex={-1}>
      <p className="preview-note">先试试各版网页，选出用起来最顺手的一版。选择只保存在这条任务里，不改原项目。</p>
      {renderAdvice(locked)}
      {proposed && latest && !usable(latest) && <p role="status" className="warning">
        {labels[latest.status]}。{latest.error} {!running && '你可以直接选择原始方案。'}
      </p>}
      {chooseLink}
    </section>
    {renderOriginals(locked)}
    <section className="choice-panel" aria-label="采纳网页版本" ref={choices} tabIndex={-1}>
      <AdoptionChoices versions={versions} choices={originals} preferred={recommended}
        locked={locked} saving={pending === 'adopt'} adopt={adopt}>
        {proposed && latest && usable(latest) && <button type="button" className="proposal-link" disabled={locked}
          onClick={() => switchComparison(latest.id)}>返回优化前后对比</button>}
      </AdoptionChoices>
      {status}
    </section>
  </>;

  const name = label(versions, adopted);
  const pickedIteration = iterations.find(item => item.id === adopted && usable(item));
  // 手动检查以采纳版为起点。历史优化报告的起点是上一版，只能把优化后数据归给当前采纳版。
  const original = adopted === 'A' || adopted === 'B' || adopted === 'C' ? adopted : undefined;
  const check = original ? originalChecks?.find(item => item.slot === original) : pickedIteration?.check;
  const savedLayout = !adoptedInspection && !pickedIteration?.layoutError ? pickedIteration?.layout : undefined;
  const screen = adoptedInspection?.report.before ?? (original ? originalLayouts?.[original] : savedLayout?.after);
  const risk = savedLayout?.after && savedLayout.verdict === 'keep' ? savedLayout.reasons[0] : undefined;
  const advisory = confirmed && !locked && (original && originalFrame?.(original)?.error
    ? '采纳版暂时无法试用。点「试用网页」，再点刷新图标重新读取。'
    : adoptedReview(check, screen, risk, adoptedInspection ? undefined : pickedIteration?.layoutError));
  const reuse = (request: string) => draft.append(splitRequest(request).text);
  const verdict = comparison ? report?.verdict : selected?.layout?.verdict;
  function showPreview(id?: string) {
    if (id !== undefined) setView(id);
    requestAnimationFrame(() => {
      preview.current?.focus({preventScroll: true});
      preview.current?.scrollIntoView({block: 'start'});
    });
  }
  const backToEditor = !running && <button type="button" className="iteration-jump" disabled={locked} onClick={draft.focus}>
    <Glyph name="down"/>返回修改
  </button>;
  return <>
    <section className="decision-brief version-current editing-version" aria-label="已采纳的网页版本" ref={conclusion} tabIndex={-1}>
      <div className="decision-row">
        <h3>{versionProblem ? '采纳版本待核对' : <><Glyph name="check"/>已采纳{name}</>}</h3>
        <span>仅本任务，原项目未改动</span>
        {!running && <button type="button" className="iteration-jump" onClick={() => showPreview(adopted)}>试用网页<Glyph name="down"/></button>}
      </div>
      {advisory && <p className="adopted-review" role="status">{advisory}</p>}
      {running ? <div className="iteration-live" role="status">
        <div className="version-actions">
          <strong>{labels[running.status]} · 优化 {running.number}</strong>
          {running.status === 'running' && <button type="button" className="stop" disabled={!!pending}
            onClick={() => void send({action: 'cancel', iterationId: running.id})}>停止优化</button>}
        </div>
        <RequestSummary request={running.request}/>
        <span>{[running.model || '默认模型', running.reasoningEffort].filter(Boolean).join(' · ')} · 可以离开页面，稍后回来查看。</span>
      </div> : <>
        {latest && !usable(latest) && <p className="warning" role="status">
          优化 {latest.number} {latest.status === 'succeeded' ? '检查未确认' : labels[latest.status]}。{latest.error} 当前仍使用{name}。
          {latest.request.trim() && <button type="button" disabled={locked} onClick={() => reuse(latest.request)}>取回修改要求</button>}
        </p>}
        {!versionProblem && <ExportControl path={path} competitionId={competitionId} version={version} revision={versions.revision}
          baseId={adopted} name={name} title={title ?? '网页'} disabled={locked} onRecheck={() => refreshStatus.current?.()}/>}
        <details className="edit-disclosure" key={adopted}>
          <summary><Glyph name="new"/>继续修改{(draft.text.trim() || draft.target) && <span>有草稿</span>}<Glyph name="down"/></summary>
          <IterationEditor name={name} draft={draft} locked={locked} starting={pending === 'improve'}
            onPick={() => setPicking(adopted)}
            onGenerate={(request, assignment) => void send({action: 'improve', baseId: adopted, request, assignment})}/>
        </details>
        {!locked && picking === adopted && <PickDialog name={name}
          cancel={() => setPicking(undefined)} choose={target => {
            setPicking(undefined);
            draft.select(target);
            requestAnimationFrame(draft.focus);
          }}>
          {props => pickedIteration
            ? <VersionComparison path={path} iteration={pickedIteration} originalPages={originalPages} renderPair={items =>
                <PickIteration {...props} items={items} id={adopted}/>}/>
            : originals.includes(adopted)
              ? <PickPage {...props} frame={originalFrame?.(adopted)}/>
              : <p role="alert">已采纳的页面暂时无法点选，请重新读取。</p>}
        </PickDialog>}
        <details className="version-layout" key={JSON.stringify([adopted, comparison?.id])}>
          <summary>首屏排版检查<span>{report ? '查看报告' : '本机检查'}</span></summary>
          <div className="version-actions">
            <strong>{comparison ? name + ' 与优化 ' + comparison.number : name} · 电脑首屏</strong>
            <button type="button" className="secondary" disabled={locked}
              onClick={() => void send({action: 'layout', baseId: adopted, iterationId: comparison?.id})}>
              {pending === 'layout' ? '正在检查…' : report ? '重新检查排版' : '检查排版'}
            </button>
          </div>
          {pending === 'layout' ? <p role="status">正在本机检查标题换行、文字大小和内容截断…</p> : <>
            {report ? <LayoutResult report={report}/> : <>
              {comparison?.layoutError && <p className="warning" role="alert">{comparison.layoutError}</p>}
              <p>在本机检查排版，发现问题时给出修改建议，不消耗模型配额。</p>
            </>}
            {inspected?.suggestion && <details className="layout-option" open={inspected.verdict !== 'better'}>
              <summary>按建议自动优化一次 · 从{name}开始</summary>
              <LayoutImprovement baseId={adopted} name={name} locked={locked}
                starting={pending === 'automatic'} report={inspected} send={send}/>
            </details>}
          </>}
        </details>
      </>}
      <History versions={versions} disabled={locked} adopt={adopt} view={showPreview} visible={selected?.id} reuse={reuse}/>
      {status}
    </section>
    <div className="iteration-preview" ref={preview} tabIndex={-1} role="region" aria-label="试用网页">
    {/* 切换版本时一起重置修改要求和预览，刷新同一版本时保留试用状态。 */}
    {!running && selected && <section key={selected.id} className="version-compare" aria-label="优化版本对比">
      <div className="version-actions compare-heading">
        <strong>优化 {selected.number} · 基于{label(versions, selected.baseId)}</strong>
        {selected.id === adopted ? <span>已采纳</span> :
          <button type="button" className={verdict === 'keep' || verdict === 'uncertain' || (!verdict && selected.layoutError) ? 'secondary' : 'primary'}
            disabled={locked} onClick={() => adopt(selected.id)}>采纳优化 {selected.number}</button>}
      </div>
      <div className="compare-links">
        <button type="button" disabled={locked} onClick={() => showPreview('')}>查看原始三版</button>
        {backToEditor}
        <details className="version-plan">
          <summary>查看这次的修改要求</summary>
          <RequestSummary request={selected.request}/>
        </details>
      </div>
      {selected.id !== adopted && <p>当前修改基于{name}。要导出优化 {selected.number} 或继续修改它，请先采纳这一版。</p>}
      {!comparison && selected.layout && !(selected.id === adopted && adoptedInspection) && <LayoutResult report={selected.layout}/>}
      {!comparison && selected.id !== adopted && selected.layoutError && <p className="warning" role="alert">{selected.layoutError}</p>}
      <VersionComparison path={path} iteration={selected} adopted={adopted} renderPair={renderPair} originalPages={originalPages}/>
    </section>}
    <details className="version-advice">
      <summary>查看原始三版的综合推荐</summary>
      {renderAdvice(locked, true)}
    </details>
    {(!selected || running) && <>
      {!running && <div className="compare-links">
        {latest && usable(latest) && <button type="button" disabled={locked}
          onClick={() => showPreview(latest.id)}>查看优化 {latest.number} 对比</button>}
        {backToEditor}
      </div>}
      {renderOriginals(locked, adopted)}
    </>}
    </div>
  </>;
}
