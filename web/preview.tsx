import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Competition } from '../server/competition-store';
import type { Advice } from '../shared/advice';
import { cannotRecommend, type AutomaticCheck } from '../shared/automatic';
import { inspectionVersion, previewVersion, type PreviewItem, type PreviewResponse, type PreviewReviews, type PreviewSource } from '../shared/preview';
import type { Recommendation } from '../shared/visual';
import { matchesRecommendation, VisualAdvice } from './visual-advice';
import { WebFusion, type WebFusionAction } from './web-fusion';
import { VersionWorkspace } from './web-versions';
import { RecoveryPrompt } from './recovery';
import { availableResults, ResultActions, type ResultTools } from './result-actions';
import { noOutputAfterExit } from '../shared/recovery';
import { api } from './api';
import { AdviceBox, AdviceResult } from './decision';
import { InteractionResults, RepairSummary } from './interaction-results';
import { staticPage, type StaticPage } from './preview-document';
import { useComponentPreviews } from './component-preview';
import type { Interact } from './component-events';
import { PreviewFrame, PreviewIcon } from './preview-frame';
import { TrialButton } from './trial-dialog';
import { previewLabel, previewName, previewSelection, usePreviewStage } from './preview-stage';
import './preview.css';

type View = {slot: string; name: string; partial?: boolean; entry?: string; page?: StaticPage; error?: string;
  notice?: string; revision?: number; busy?: boolean; interact?: Interact};
type PreviewProps = WebFusionAction & {competition: Competition; title?: string; disabled: boolean; busy: boolean; onBusy: (busy: boolean) => void; closed: boolean;
  tools?: ResultTools; actionsOnly?: boolean; recorded?: boolean};

export function hasWebChanges(competition: Competition, direct = false) {
  // 普通项目也会自动修复。改了两遍配置文件的任务无需展示空白网页预览。
  return competition.candidates.some(candidate => (!direct && candidate.executions.length > 1) ||
    candidate.executions.some(run => run.files.some(file =>
      /\.(?:html?|[jt]sx|css|png|jpe?g|webp|gif)$/i.test(file.path) && file.status !== 'deleted')));
}

export function matchesPreview(record: Competition, response: PreviewResponse) {
  return response.competitionId === record.id && response.runId === (record.acceptance?.id ?? null)
    && response.items.length === record.candidates.length && record.candidates.every((candidate, i) => {
      const item = response.items[i];
      const lane = record.acceptance?.lanes.find(lane => lane.candidateId === candidate.id);
      return item.candidateId === candidate.id && item.slot === candidate.slot &&
        item.executionId === candidate.executions.at(-1)?.id &&
        ('error' in item || !lane?.snapshot || lane.snapshot.hash === item.snapshotHash);
    });
}

function buildView(source: PreviewItem, name: string, demo = false): View {
  const {slot} = source;
  if ('error' in source) return {slot, name, error: source.error};
  if (source.componentId && !source.html) return {slot, name, entry: source.entry};
  try {
    return {slot, name, entry: demo ? undefined : source.entry, page: staticPage(source, !demo && !source.componentId), notice: source.componentNotice};
  } catch (reason) {
    return {slot, name, error: reason instanceof Error ? reason.message : '暂时看不到这一版的页面。'};
  }
}

const checkNote = '每版最多试 3 个操作，每次都从头开始。按钮和输入框分开编号。页面有反应，功能也可能有问题。';

type CheckEvents = {onChecks?: (checks: AutomaticCheck[]) => void; onChecking?: (value: boolean) => void};

function LocalCheck({items, disabled, onChecks, onChecking, guidanceId}: CheckEvents & {
  items: PreviewItem[]; disabled?: boolean; guidanceId: string;
}) {
  const ids = items.flatMap(item => 'componentId' in item && item.componentId ? [item.componentId] : []);
  const [results, setResults] = useState<AutomaticCheck[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => {
    if (current.current) {
      current.current.abort();
      current.current = null;
      onChecking?.(false);
    }
  }, [onChecking]);
  if (!ids.length) return null;
  async function run() {
    if (current.current || disabled) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    onChecking?.(true);
    setError('');
    try {
      const {checks} = await api<{checks: AutomaticCheck[]}>('/preview/check',
        {componentIds: ids, confirmCheck: true}, controller.signal);
      if (!controller.signal.aborted) {
        if (onChecks) onChecks(checks);
        else setResults(checks);
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '检查中断，请重试。');
    } finally {
      if (current.current === controller) { current.current = null; setBusy(false); onChecking?.(false); }
    }
  }
  if (results) return <section className="decision-brief" aria-label="本机试用结果">
    <h3>本机试用结果</h3>
    <InteractionResults checks={results}/>
    <p className="preview-note">{checkNote}</p>
  </section>;
  return <>
    <div className="preview-check">
      {busy ? <><span role="status">正在试点按钮、填写输入框…</span>
        <button type="button" className="preview-action" onClick={() => current.current?.abort()}>停止检查</button></>
        : <button type="button" className="preview-action" disabled={disabled} onClick={() => void run()} aria-describedby={guidanceId}
          title="在副本上试试按钮和输入框，不改当前页面，也不调用 AI。"><PreviewIcon name="check"/>检查交互</button>}
    </div>
    {error && <p className="warning" role="alert">{error}</p>}
  </>;
}

export function PreviewBoard({views, storageKey, demo = false, refresh, disabled, start, checkItems, comparing, recommended, adopted, preferred, improving, initialSlot, onChecks, onChecking}: CheckEvents & {
  views: View[]; storageKey?: string; demo?: boolean; refresh?: () => void; disabled?: boolean;
  start?: () => void; checkItems?: PreviewItem[]; comparing?: string; recommended?: string | null;
  adopted?: string; preferred?: string; improving?: boolean; initialSlot?: string;
}) {
  const stage = usePreviewStage();
  const [selected, setSelected] = useState<string>();
  const guidanceId = useId();
  const [favorite, setFavorite] = useState(() => {
    try { return storageKey ? sessionStorage.getItem(storageKey) ?? '' : ''; } catch { return ''; }
  });
  function prefer(slot: string) {
    const choice = slot === favorite ? '' : slot;
    setFavorite(choice);
    if (storageKey) {
      try { sessionStorage.setItem(storageKey, choice); } catch { /* 浏览器禁用存储时仅保留当前页选择。 */ }
    }
  }
  const any = views.some(view => view.page);
  const interactive = views.some(view => view.interact);
  const trial = views.some(view => !view.partial && view.page?.trial);
  const runnable = views.some(view => !view.partial && view.page?.projectTrial);
  const trio = views.length === 3 && views.some(view => view.slot === 'C');
  // 双版的代码建议和优化前后的排版建议都只影响试用顺序，不能当作采纳记录。
  const codeChoice = !adopted && !improving ? preferred : undefined;
  // 单版试用只改变可见内容，保留各版 iframe 和操作状态，绝不写入偏好或采纳记录。
  const switchable = views.length > 1 && views.every(view => view.page && !view.error && !view.partial && !view.notice);
  const slots = views.map(view => view.slot);
  const selectedSlot = previewSelection(slots, stage.width, selected, [initialSlot, adopted, preferred, recommended]);
  const single = switchable ? !!selectedSlot : stage.focused && !!selected && slots.includes(selected);
  const tiny = switchable && !single && stage.width > 0 && stage.width / views.length < 260;
  function enlarge(slot: string) {
    switchTo(slot);
    stage.enter();
  }
  function switchTo(slot: string) {
    setSelected(slot);
    if (stage.focused) stage.dialog.current?.scrollTo(0, 0);
  }
  const versionName = improving ? previewLabel : previewName;
  const canCheck = checkItems?.some(item => 'componentId' in item && item.componentId);
  const heading = improving ? '对比优化前后' : comparing ? '方案 ' + comparing + ' · 修复前后' : demo ? '今日任务' : trio ? '对比三版网页' : '网页预览';
  return <section className="preview-board" ref={stage.holder} tabIndex={-1}
    aria-label={improving ? '优化前后对比' : comparing ? '修复前后对比' : '网页并排预览'}>
    <dialog open ref={stage.dialog} className="preview-stage"
      aria-label={stage.focused ? '专注对比' : heading}
      onCancel={event => { event.preventDefault(); stage.exit(); }}>
      <div className="preview-controls">
        <div className="preview-tools">
          <h3>{heading}{demo && <span>内置示例</span>}</h3>
          {checkItems && <LocalCheck items={checkItems} disabled={disabled} onChecks={onChecks} onChecking={onChecking} guidanceId={guidanceId}/>}
          {refresh && <button type="button" className="preview-action preview-refresh" title="刷新预览，清空这次试用的操作"
            aria-label="重新读取" disabled={disabled} onClick={refresh}><PreviewIcon name="refresh"/></button>}
          {start && <button type="button" className="primary preview-start" disabled={disabled} onClick={start} aria-describedby={guidanceId}>
            <PreviewIcon name="play"/>开始试用</button>}
          {stage.focused ? <button type="button" className="preview-focus" ref={stage.closeButton} onClick={stage.exit}
            title="退出专注对比（Esc）"><PreviewIcon name="close"/>返回任务</button> :
            switchable && <button type="button" className="preview-focus" aria-haspopup="dialog"
              onClick={() => enlarge('')}><PreviewIcon name="expand"/>专注对比</button>}
        </div>
        <p className="preview-note preview-guidance" id={guidanceId}><PreviewIcon name={demo ? 'page' : 'lock'}/><span>
          {demo ? '点任务切换完成状态，或试试筛选。放大查看会保留操作。' :
            start ? '点「开始试用」就能操作网页。只在这台电脑上试，不启动项目，也不联网。请勿输入敏感信息。' :
            interactive ? '输入的内容只用于这台电脑上的试用，刷新就会清空。请勿填写敏感信息。' :
            runnable ? '「试试筛选」用的是 6 条示例任务。点「运行看看」并确认后，工作台会用模拟数据运行项目副本，不改原文件。' :
            trial ? '下方可以看页面布局。点试用按钮就能操作，不会启动整个项目。' :
            '这里只能看页面布局，按钮和筛选暂时不能用。文件有改动时，请刷新预览。'}
          {canCheck && ' 检查交互只在副本上操作，不调用 AI。'}
        </span></p>
        {switchable && <div className={'preview-switch preview-tabs' + (trio ? ' trio-tabs' : '')}
          role="group" aria-label="切换试用版本" onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
            const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
            const index = buttons.indexOf(event.target as HTMLButtonElement);
            if (index < 0) return;
            event.preventDefault();
            const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
            buttons[next].focus({preventScroll: true});
            switchTo(slots[next] ?? '');
          }}>
          {views.map(view => <button key={view.slot} type="button" aria-pressed={selectedSlot === view.slot}
            onClick={() => switchTo(view.slot)}>
            {versionName(view.slot)}
            {adopted === view.slot ? <small>已采纳</small> : !adopted && recommended === view.slot ? <small>推荐</small> :
              !adopted && preferred === view.slot ? <small>{improving ? '建议先看' : 'AI 建议先看'}</small> : null}
          </button>)}
          <button type="button" aria-pressed={selectedSlot === ''} onClick={() => switchTo('')}>全部并排</button>
        </div>}
      </div>
      {tiny && <p className="preview-zoom-note">点击任一画面，放大试用</p>}
      <div className={'preview-pair' + (trio ? ' preview-trio' : '') + (improving ? ' preview-improvement' : '')}
        data-mode={single || views.length === 1 ? 'single' : switchable ? 'grid' : 'partial'} data-mini={tiny || undefined}>
        {views.map(view => <article key={view.slot} data-slot={view.slot} aria-label={view.slot + ' · ' + view.name}
          data-inactive={(single && selectedSlot !== view.slot) || undefined}
          className={'preview-card' + (favorite === view.slot ? ' preferred' : '') +
          (view.slot === 'C' ? ' preview-fused' : '') + (recommended === view.slot ? ' preview-recommended' : '') +
          (adopted === view.slot ? ' preview-adopted' : '')}>
          <header>
            <strong>{versionName(view.slot)}</strong>
            <span className="preview-model" title={[view.name, view.entry].filter(Boolean).join(' · ')}>
              {view.name}{improving && adopted && adopted !== view.slot && view.slot !== views[0]?.slot && ' · 未采纳'}
            </span>
            {adopted === view.slot ? <span className="preview-pick">已采纳</span> :
              recommended === view.slot ? <span className="preview-pick">AI 推荐</span> :
              codeChoice === view.slot && <span className="preview-pick preview-code-pick">AI 建议先看<small>代码建议，未看画面</small></span>}
            {view.partial ? <span className="preview-partial" title="执行未完成，仅展示部分结果">部分结果</span> :
              view.interact && <span className="preview-live">{view.busy ? '更新中' : '可交互'}</span>}
            {!view.partial && view.page?.trial && <TrialButton key={view.slot} slot={view.slot} page={view.page} disabled={disabled}/>}
            {view.page && !(stage.focused && single) && <button type="button" className="preview-action preview-expand" title="放大查看"
              aria-label={'放大' + previewLabel(view.slot)}
              onClick={() => enlarge(view.slot)}><PreviewIcon name="expand"/></button>}
          </header>
          {view.page ? <>
            <div className="preview-media">
              <div inert={tiny || undefined}><PreviewFrame {...view} page={view.page}/></div>
              {tiny && <button type="button" className="preview-zoom" aria-label={'试用' + versionName(view.slot)}
                onClick={() => enlarge(view.slot)}/>}
            </div>
            {view.page.limited && <p className="preview-note">预览只显示了部分内容，实际运行时可能会有不同。</p>}
            {storageKey && <button type="button" className="preview-vote" aria-pressed={favorite === view.slot}
              onClick={() => prefer(view.slot)}><PreviewIcon name="heart"/>更喜欢 {view.slot}</button>}
          </> : <p className="preview-unavailable" role="status"><PreviewIcon name="page"/>
            {view.busy ? '正在载入页面…' : view.error ?? (start ? '点击「开始试用」打开页面' : '正在准备预览…')}</p>}
          {view.notice && <p className="preview-note" role="status">{view.notice}</p>}
        </article>)}
      </div>
      {storageKey && any && <p className="preview-note" role="status">{favorite
        ? '你更喜欢方案 ' + favorite + ' 的外观。再点一次就能取消。' : '点「更喜欢」只记下你喜欢哪一版的外观。'}
        {demo ? '演示不会创建任务或调用 AI。' : '关掉这个标签页就会清空。这个选择不影响检查结果，也不会修改原项目。'}</p>}
    </dialog>
  </section>;
}

function useViews(items: PreviewItem[], competition?: Competition, auto = false) {
  const demo = !competition;
  const {frames, started, start, perform} = useComponentPreviews(items, demo || auto);
  const pages = useMemo(() => items.map(item => buildView(item, '', !competition)), [items, demo]);
  const views: View[] = pages.map((page, i) => {
    const item = items[i];
    const latest = competition?.candidates.find(c => c.id === item.candidateId)?.executions.find(e => e.id === item.executionId);
    const name = !latest ? (item.slot === 'A' ? '清单视图' : '进度看板') : latest.model || '默认模型';
    const partial = !!latest && latest.status !== 'succeeded';
    if ('error' in item || !item.componentId) return {...page, name, partial};
    const frame = frames[item.componentId];
    if (!frame) return {...page, name, partial};
    if (!frame.page) {
      const fallback = frame.error && page.page;
      return {slot: item.slot, name, partial, busy: frame.busy, error: frame.error, page: fallback || undefined,
        notice: fallback ? '现在只能看页面布局。' + frame.error : undefined};
    }
    return {slot: item.slot, name, partial, entry: item.componentEntry, ...frame,
      interact: (action, revision) => void perform(item, revision, action)};
  });
  const supported = items.some(item => !('error' in item) && item.componentId);
  return {views, frames, start: supported && !started ? start : undefined};
}

function DemoBoard({items, refresh}: {items: PreviewItem[]; refresh: () => void}) {
  const {views} = useViews(items);
  return <PreviewBoard views={views} storageKey="agent-workspace.preview.demo" demo refresh={refresh} checkItems={items}/>;
}

export function PreviewDemo() {
  const [items, setItems] = useState<PreviewItem[]>();
  const [error, setError] = useState('');
  const [revision, reload] = useState(0);
  function refresh() { setItems(undefined); setError(''); reload(n => n + 1); }
  useEffect(() => {
    const controller = new AbortController();
    void api<{items: PreviewItem[]}>('/preview/examples', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setItems(value.items); })
      .catch(() => { if (!controller.signal.aborted) setError('暂时打不开示例。'); });
    return () => controller.abort();
  }, [revision]);
  if (error) return <p className="warning" role="alert">{error}<button onClick={refresh}>重试</button></p>;
  return items ? <DemoBoard items={items} refresh={refresh}/> : <p role="status">正在打开示例…</p>;
}

function OriginalPair({competition, original, current, start}: {
  competition: Competition; original: PreviewItem[]; current: View; start?: () => void;
}) {
  const {views} = useViews(original, competition, true);
  return <PreviewBoard comparing={current.slot} start={start}
    views={[{...views[0], slot: '修复前'}, {...current, slot: '当前版本'}]}/>;
}

function IterationPair({competition, items, refresh, adopted, preferred}: {
  competition: Competition; items: PreviewSource[]; refresh: () => void; adopted?: string; preferred?: string;
}) {
  const {views} = useViews(items, competition, true);
  // 查看基于已采纳版生成的新结果时，先展示修改后页面。采纳标识仍跟随真实记录。
  return <PreviewBoard improving refresh={refresh} adopted={adopted} preferred={preferred}
    initialSlot={adopted === items[0]?.slot ? items[1]?.slot : undefined}
    views={views.map((view, i) => ({...view, name: i === 0 ? '优化前' : '优化后'}))}/>;
}

function RepairComparison({competition, current, start}: {competition: Competition; current: View; start?: () => void}) {
  const candidate = competition.candidates.find(item => item.slot === current.slot)!;
  const [original, setOriginal] = useState<PreviewItem[]>();
  useEffect(() => {
    const controller = new AbortController();
    const path = '/tasks/' + encodeURIComponent(competition.taskId) + '/preview/original/' + encodeURIComponent(candidate.id);
    const executionId = candidate.executions[0].id;
    void api<{item: PreviewSource}>(path, undefined, controller.signal).then(({item}) => {
      if (item.slot !== candidate.slot || item.candidateId !== candidate.id || item.executionId !== executionId) {
        throw new Error('找不到这次修改对应的原版，请刷新预览。');
      }
      if (!controller.signal.aborted) setOriginal([item]);
    }).catch(reason => {
      if (!controller.signal.aborted) setOriginal([{candidateId: candidate.id, slot: candidate.slot, executionId,
        error: reason instanceof Error ? reason.message : '无法读取修复前的页面。'}]);
    });
    return () => controller.abort();
  }, [competition.taskId, candidate.id, candidate.slot, candidate.executions[0].id]);
  return original ? <OriginalPair competition={competition} original={original} current={current} start={start}/>
    : <p role="status">正在读取修复前的页面…</p>;
}

export function LoadedPreview({response, competition, title, closed, busy, onBusy, disabled, refresh, tools, recorded, ...action}: PreviewProps & {
  response: PreviewResponse; refresh: () => void;
}) {
  const [advice, setAdvice] = useState<Advice>();
  const [visual, setVisual] = useState<PreviewReviews['visual']>();
  const [recommendation, setRecommendation] = useState<Recommendation>();
  const [manual, setManual] = useState<AutomaticCheck[]>();
  const [checking, setChecking] = useState(false);
  const [comparing, compare] = useState('');
  const version = previewVersion(response.items);
  const inspected = inspectionVersion(response.items);
  const pair = !closed && !competition.acceptance && !competition.fusion;
  const automatic = pair && response.automatic?.version === inspected
    ? response.automatic : undefined;
  const fusion = competition.fusion?.kind === 'web' ? competition.fusion : undefined;
  const verified = fusion?.status === 'succeeded' && fusion.version && fusion.version === inspected ? fusion.checks : undefined;
  const checks = verified ?? automatic?.checks ?? manual;
  const checksMatch = checks?.length === response.items.length && checks.every((item, i) => item.slot === response.items[i].slot);
  const checked = checksMatch && checks.every(item => item.ok);
  const issue = checks && (!checked || checks.some(cannotRecommend));
  // 手动检查只更新报告，不能重启正在试用的组件。
  const {views, frames, start} = useViews(response.items, competition, !!checked && !manual);
  const repaired = competition.candidates.filter(item => item.kind === 'implementation' && item.executions.length === 2
    && !item.executions[1].recoveredFrom);
  const current = views.find(view => view.slot === comparing);
  const succeeded = competition.status === 'succeeded'
    && competition.candidates.every(c => c.executions.at(-1)?.status === 'succeeded');
  // 由已保存的执行记录判断，服务重启后也不把未完成的产物当成通过评审的版本。
  const ready = pair && !current && response.items.length === 2 && !succeeded
    ? views.find((view, i) => {
      const item = response.items[i];
      return !view.error && !('error' in item) && (view.page || item.componentId)
        && competition.candidates[i]?.executions.at(-1)?.status === 'succeeded';
    }) : undefined;
  const incomplete = ready && competition.candidates.find(c => c.executions.at(-1)?.status === 'failed');
  const onlyReady = ready && incomplete && noOutputAfterExit(incomplete.executions.at(-1)) &&
    response.items.some(item => item.slot === incomplete.slot && 'error' in item) ? ready : undefined;
  const componentVersion = response.items.every(item => 'componentId' in item && item.componentId) ? version : undefined;
  // C 超时时没有成功复验的版本号。续跑绑定当前三份预览，同时核对当初用于融合的 A、B。
  const resumeFusion = !closed && !current && !issue && fusion?.status === 'failed' && response.items.length === 3
    && matchesPreview(competition, response) && response.items[0].snapshotHash === fusion.sourceHashes.A
    && response.items[1].snapshotHash === fusion.sourceHashes.B && componentVersion;
  const complete = views.every(view => view.page) && succeeded;
  const canCompare = !recorded && !current && pair && !issue && succeeded && response.items.length === 2;
  const canFuse = canCompare && response.items.every(item => 'componentId' in item && item.componentId)
    && views.every(view => !view.error && !view.notice);
  const versionReady = !closed && !competition.acceptance && succeeded && !issue && fusion?.status === 'succeeded'
    && verified?.length === 3 && response.items.length === 3 && response.items.every((item, i) =>
      item.slot === ['A', 'B', 'C'][i] && verified[i].slot === item.slot && 'componentId' in item && item.componentId);
  const canRecommend = versionReady && !current;
  const previous = recommendation ?? response.recommendation;
  const result = canRecommend && version && previous && matchesRecommendation(previous, version) ? previous : undefined;
  // 仅沿用本轮两份源码对应的建议。新点评优先，展示和发送使用同一份内容。
  function valid<T extends Advice>(item?: T) {
    return item && item.runId === version && (item.choice === null || ['A', 'B'].includes(item.choice)) ? item : undefined;
  }
  const code = valid(advice) ?? valid(response.reviews?.code) ?? valid(automatic?.advice);
  const review = valid(visual) ?? valid(response.reviews?.visual);
  const pairAdvice = canCompare && version && (automatic || complete) && views.every(view => !view.error && !view.notice)
    ? code : undefined;
  const locked = disabled || busy || checking;
  const renderAdvice = (blocked: boolean, embedded = false) => canRecommend && version && <VisualAdvice recommend embedded={embedded} key={version}
    competition={competition} version={version} disabled={blocked} busy={busy} onBusy={onBusy}
    previous={result} onAdvice={setRecommendation}/>;
  const localResults = checks && <>
    <InteractionResults checks={checks}/>
    <p className="preview-note">{checkNote}</p>
  </>;
  const summary = verified && !issue ? <details className="trio-checks" aria-label="融合后复查结果">
      <summary>三版都能显示 · 看看工作台试了哪些操作</summary>
      {localResults}
    </details> : checks && <section className="decision-brief" aria-label={verified ? '融合后复查结果' : automatic ? '自动协作结果' : '本机试用结果'}>
      {automatic && pairAdvice ? <AdviceResult advice={pairAdvice} automatic/> :
        <h3>{!checksMatch ? '方案变了，请刷新预览' : !checked ? '部分页面没有正常显示' : issue ? '有些操作还需要你试一下' :
        automatic ? '两版都能显示，试试哪版更顺手' : '本机试用结果'}</h3>}
      {automatic?.beforeRepair && <RepairSummary before={automatic.beforeRepair} after={automatic.checks}/>}
      {automatic && !issue ? <details className="trio-checks">
        <summary>两版都能显示 · 看看工作台试了哪些操作</summary>
        {localResults}
      </details> : localResults}
    </section>;
  const renderBoards = (blocked: boolean, adopted?: string) => <>
    {!!repaired.length && <div className="local-check" role="group" aria-label="修复版本">
      {repaired.map(item => <button key={item.id} type="button" className="secondary" disabled={current ? locked : blocked}
        aria-pressed={item.slot === comparing} onClick={() => compare(item.slot === comparing ? '' : item.slot)}>
        {comparing === item.slot ? '返回方案对比' : '对比 ' + item.slot + ' 修复前后'}
      </button>)}
      <span>原版是修复前保存的页面，当前版本是项目副本里的页面。</span>
    </div>}
    {current ? <RepairComparison key={current.slot} competition={competition} current={current} start={start}/>
      : <PreviewBoard views={onlyReady ? [onlyReady] : views} start={start} checkItems={checks ? undefined : response.items} recommended={result?.choice}
        adopted={adopted} preferred={pairAdvice?.choice ?? undefined} onChecks={setManual} onChecking={setChecking}
        storageKey={!closed && version && complete && !response.versions ? 'agent-workspace.preview.' + version : undefined}
        refresh={refresh} disabled={blocked}/>}
  </>;
  if (versionReady && version && response.versions) return <VersionWorkspace key={version}
    taskId={competition.taskId} title={title} competitionId={competition.id} version={version} initial={response.versions}
    originalFrame={slot => {
      const item = response.items.find(item => item.slot === slot);
      return item && 'componentId' in item && item.componentId ? frames[item.componentId] : undefined;
    }}
    recommended={result?.choice} disabled={locked || !!current} onBusy={onBusy} renderAdvice={renderAdvice}
    renderOriginals={(blocked, adopted) => <>{summary}{renderBoards(blocked, adopted)}</>}
    renderPair={(items, reload, adopted, preferred) => <IterationPair items={items} competition={competition}
      refresh={reload} adopted={adopted} preferred={preferred}/>}/>;
  return <>
    {renderAdvice(locked)}
    {!recorded && ready && incomplete && <RecoveryPrompt stage="pair" competition={competition} ready={ready.slot} failed={incomplete.slot} empty={!!onlyReady}
      staticOnly={!ready.page?.trial && !response.items.some(item => item.slot === ready.slot && 'componentId' in item && item.componentId)}
      version={componentVersion} disabled={locked} onBusy={onBusy}/>}
    {resumeFusion && <RecoveryPrompt key={resumeFusion} stage="fusion" competition={competition} version={resumeFusion}
      disabled={locked} onBusy={onBusy}/>}
    {summary}
    {tools && !current && <ResultActions {...tools} taskId={competition.taskId} disabled={locked}
      reports={response.localReports} priorReports={response.priorReports}
      choices={availableResults(competition, response.items)}/>}
    {fusion?.status === 'succeeded' && fusion.version && !verified && <p className="warning" role="status">融合后文件有改动，已隐藏旧检查结果。点「检查交互」可以再试一次。</p>}
    {renderBoards(locked)}
    {canFuse && version && <WebFusion key={version} {...action} competitionId={competition.id} version={version}
      reviews={{code, visual: review}} disabled={locked}/>}
    {canCompare && complete && version &&
      <VisualAdvice key={version} competition={competition} version={version} disabled={locked} busy={busy} onBusy={onBusy}
        previous={review} onAdvice={setVisual}/>}
    {!automatic && pairAdvice && <section className="decision-brief" aria-label="网页技术点评">
      <h3>代码建议</h3>
      <AdviceResult advice={pairAdvice} web/>
    </section>}
    {canCompare && !code && complete && version && <AdviceBox web enabled
      headline="想知道哪版代码更可靠？" detail="AI 会对比两版代码，找出可能的问题。它看不到页面长什么样，也不会实际测试功能。"
      version={version} eligible={views.map(view => view.slot)} competition={competition} disabled={locked}
      busy={busy} onBusy={onBusy} onAdvice={setAdvice}/>}
  </>;
}

export function WebPreview(props: PreviewProps) {
  const {competition, disabled} = props;
  const [revision, reload] = useState(0);
  const [response, setResponse] = useState<PreviewResponse>();
  const [error, setError] = useState('');
  const path = '/tasks/' + encodeURIComponent(competition.taskId) + '/preview';
  function refresh() {
    setError('');
    setResponse(undefined);
    reload(v => v + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    void api<PreviewResponse>(path, undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) setResponse(value);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法读取预览。');
    });
    return () => controller.abort();
  }, [path, revision]);
  const invalid = error || (response && !matchesPreview(competition, response));
  if (invalid || props.actionsOnly) return <>
    {props.tools && <ResultActions {...props.tools} taskId={competition.taskId} disabled={disabled}
      reports={invalid ? undefined : response?.localReports} priorReports={invalid ? undefined : response?.priorReports}
      choices={response && !invalid ? availableResults(competition, response.items) : []}/>}
    {invalid && <p className="warning" role="alert">
      {error || '方案已更新，请刷新预览。'}<button disabled={disabled} onClick={refresh}>刷新预览</button>
    </p>}
  </>;
  return response ? <LoadedPreview {...props} response={response} refresh={refresh}/>
    : <p className="quiet" role="status">正在读取各方案的网页…</p>;
}
