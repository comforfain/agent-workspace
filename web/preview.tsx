import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Competition } from '../server/competition-store';
import type { Advice } from '../shared/advice';
import { cannotRecommend, type AutomaticCheck } from '../shared/automatic';
import { inspectionVersion, previewVersion, type PreviewItem, type PreviewResponse, type PreviewReviews, type PreviewSource } from '../shared/preview';
import type { Recommendation } from '../shared/visual';
import { matchesRecommendation, VisualAdvice } from './visual-advice';
import { WebFusion, type WebFusionAction } from './web-fusion';
import { VersionWorkspace } from './web-versions';
import { RecoveryPrompt } from './recovery';
import { availableResults, ResultActions, type ResultTools, type TrialLinks } from './result-actions';
import { noOutputAfterExit } from '../shared/recovery';
import { api } from './api';
import { matchesPreview } from './preview-match';
import { AdviceBox, AdviceResult, currentAdvice, WebAdviceDetails } from './decision';
import { InteractionResults, RepairSummary } from './interaction-results';
import { staticPage, type StaticPage } from './preview-document';
import { repairComparison, useComparison } from './preview-comparison';
import { useComponentPreviews } from './component-preview';
import type { Interact } from './component-events';
import { PreviewFrame, PreviewIcon } from './preview-frame';
import { TrialButton } from './trial-dialog';
import { previewLabel, previewName, previewSelection, usePreviewStage } from './preview-stage';
import './preview.css';

type View = {slot: string; name: string; partial?: boolean; entry?: string; page?: StaticPage; error?: string; retry?: () => void;
  notice?: string; revision?: number; busy?: boolean; interact?: Interact};
export type PreviewProps = WebFusionAction & {competition: Competition; title?: string; disabled: boolean; busy: boolean; onBusy: (busy: boolean) => void; closed: boolean;
  onWebSelection?: (taskId?: string) => void;
  tools?: ResultTools; actionsOnly?: boolean; recorded?: boolean; unfinished?: (awaitingPreview:boolean) => ReactNode};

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
type PageInspection = {version?:string; checks:AutomaticCheck[]};

// 检查接口按请求顺序返回结果。任何一项对不上，都不能把另一版的问题套到当前版上。
export function previewCheckEvidence(record:Competition, response:PreviewResponse, report?:PageInspection) {
  if (!report) return {issueSlots:[] as string[],mismatch:false};
  const {items} = response;
  const {version,checks} = report;
  if (!version || version !== inspectionVersion(items) || !matchesPreview(record,response) ||
    !Array.isArray(checks) || checks.length !== items.length || new Set(items.map(item => item.slot)).size !== items.length ||
    checks.some((item,i) => !item?.slot || item.slot !== items[i].slot || typeof item.ok !== 'boolean' || !Array.isArray(item.trials))) {
    return {issueSlots:[] as string[],mismatch:true};
  }
  return {issueSlots:checks.filter(cannotRecommend).map(item => item.slot),mismatch:false};
}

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

// 重新读取会卸载本轮结果，只有明确放弃后才允许清空。提示只传内容类别，不传草稿原文。
export function PreviewRefresh({refresh, disabled, loss, pending, ask}: {
  refresh: () => void; disabled?: boolean; loss?: string; pending: string; ask: (loss:string) => void;
}) {
  const confirming = !!loss && pending === loss;
  return <>
    <button type="button" className="preview-action preview-refresh" title="刷新预览，清空这次试用的操作"
      aria-label="重新读取" disabled={disabled} aria-expanded={loss ? confirming : undefined}
      onClick={() => loss ? ask(confirming ? '' : loss) : refresh()}><PreviewIcon name="refresh"/></button>
    {confirming && <div className="warning local-check" role="alert">
      <span>重新读取会丢弃{loss}，并清空网页试用操作。</span>
      <button type="button" className="secondary" onClick={() => ask('')}>取消</button>
      <button type="button" className="secondary" disabled={disabled} onClick={refresh}>放弃并重新读取</button>
    </div>}
  </>;
}

export function PreviewBoard({views, storageKey: preferenceKey, demo = false, refresh, disabled, start, checkItems, comparing, recommended: suggestion, adopted: webAdopted, preferred, improving, initialSlot, onChecks, onChecking, reviewable, feedback, changedFusion}: CheckEvents & {
  views: View[]; storageKey?: string; demo?: boolean; refresh?: () => void; disabled?: boolean;
  start?: () => void; checkItems?: PreviewItem[]; comparing?: string; recommended?: string | null;
  adopted?: string; preferred?: string; improving?: boolean; initialSlot?: string; reviewable?: boolean;
  feedback?: TrialLinks; changedFusion?: boolean;
}) {
  const stage = usePreviewStage();
  const [selected, setSelected] = useState<string>();
  const [pendingRefresh, askRefresh] = useState('');
  const guidanceId = useId();
  const history = feedback?.history;
  const storageKey = history ? undefined : preferenceKey;
  // 工作台核对过写入记录后才会传入 applied。选中、偏好或推荐都不能代替这条记录。
  const linked = (slot?: string) => slot && feedback?.slots.includes(slot) &&
    views.some(view => view.slot === slot && !view.partial && !view.error) ? slot : undefined;
  const applied = history === 'merged' ? linked(feedback?.applied) : undefined;
  const inspecting = history ? undefined : linked(feedback?.selected);
  const adopted = history ? applied : webAdopted;
  const badge = applied ? '已采用' : '已采纳';
  // 上方换版后再跟随一次。之后用户可以单独切换试用视图，保留原来的 iframe 和输入。
  useLayoutEffect(() => { setSelected(undefined); }, [history, applied, inspecting]);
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
  // 有一版能看就保留对照。所有版本都打不开时，只列出原因和重试入口。
  const unavailable = !any && !start && views.every(view => view.error && !view.busy && !view.retry);
  const interactive = views.some(view => view.interact);
  const trial = views.some(view => !view.partial && view.page?.trial);
  const runnable = views.some(view => !view.partial && view.page?.projectTrial);
  const trio = views.length === 3 && views.some(view => view.slot === 'C');
  // 双版的代码建议和优化前后的排版建议都只影响试用顺序，不能当作采纳记录。
  // 本机检查和手动反馈都可以暂停推荐，但只有用户记录的问题才显示反馈入口上的「查看问题」。
  const paused = (slot: string) => !history && !improving && views.length === 2 &&
    (feedback?.issues.includes(slot) || feedback?.cautions?.includes(slot));
  const recommended = !history && suggestion && !paused(suggestion) ? suggestion : undefined;
  const codeChoice = !history && !adopted && !improving && preferred && !paused(preferred) ? preferred : undefined;
  // 单版试用只改变可见内容，保留各版 iframe 和操作状态，绝不写入偏好或采纳记录。
  const switchable = views.length > 1 && views.every(view => view.page && !view.error && !view.partial && !view.notice);
  const slots = views.map(view => view.slot);
  const pick = previewSelection(slots, stage.width, selected ?? (history ? applied ?? '' : undefined),
    [initialSlot, adopted, inspecting, improving ? preferred : codeChoice, recommended]);
  // 窄窗口会默认打开第一版。若它需要核对，改为并排，保留手动选择和已采纳的版本。
  const selectedSlot = paused(pick) && pick !== selected && pick !== initialSlot && pick !== adopted && pick !== inspecting ? '' : pick;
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
  return <section className="preview-board" id={feedback ? 'result-preview' : undefined} ref={stage.holder} tabIndex={-1}
    aria-label={improving ? '优化前后对比' : comparing ? '修复前后对比' : '网页并排预览'}>
    {changedFusion && <p className="warning" role="status">当前网页和融合时的版本对不上，已隐藏旧检查结果。
      {!checkItems ? '上方显示本次检查结果。' : canCheck && !disabled && '点「检查交互」可以再试一次。'}</p>}
    <dialog open ref={stage.dialog} className="preview-stage"
      aria-label={stage.focused ? '专注对比' : heading}
      onCancel={event => { event.preventDefault(); stage.exit(); }}>
      <div className="preview-controls">
        <div className="preview-tools">
          <h3>{unavailable ? '暂时看不到网页预览' : heading}{demo && <span>内置示例</span>}</h3>
          {reviewable && (!history || applied) && !unavailable && !stage.focused &&
            <a className="preview-review-link" href="#result-review">看检查结果</a>}
          {checkItems && <LocalCheck items={checkItems} disabled={disabled} onChecks={onChecks} onChecking={onChecking} guidanceId={guidanceId}/>}
          {refresh && <PreviewRefresh refresh={refresh} disabled={disabled} loss={feedback?.refreshLoss}
            pending={pendingRefresh} ask={askRefresh}/>}
          {start && <button type="button" className="primary preview-start" disabled={disabled} onClick={start} aria-describedby={guidanceId}>
            <PreviewIcon name="play"/>开始试用</button>}
          {stage.focused ? <button type="button" className="preview-focus" ref={stage.closeButton} onClick={stage.exit}
            title="退出专注对比（Esc）"><PreviewIcon name="close"/>返回任务</button> :
            switchable && <button type="button" className="preview-focus" aria-haspopup="dialog"
              onClick={() => enlarge('')}><PreviewIcon name="expand"/>专注对比</button>}
        </div>
        {!unavailable && <p className="preview-note preview-guidance" id={guidanceId}><PreviewIcon name={demo ? 'page' : 'lock'}/><span>
          {history && <strong>{applied ? '这里展示的是当时的方案副本，原项目之后可能有改动。'
            : history === 'rolled_back' ? '已撤销对原项目的修改。这里显示当前方案副本，可能与当时采用的版本不同。'
            : history === 'interrupted' ? '这里只能看方案副本，原项目的文件还需要核对。'
            : '当前副本与当时采用的版本还没核对上。'}</strong>}
          {demo ? '点任务切换完成状态，或试试筛选。放大查看会保留操作。' :
            start ? '点「开始试用」就能操作网页。只在这台电脑上试，不启动项目，也不联网。请勿输入敏感信息。' :
            interactive ? '输入的内容只用于这台电脑上的试用，刷新就会清空。请勿填写敏感信息。' :
            runnable ? '「试试筛选」用的是 6 条示例任务。点「运行看看」并确认后，工作台会用模拟数据运行项目副本，不改原文件。' :
            trial ? '下方可以看页面布局。点试用按钮就能操作，不会启动整个项目。' :
            '这里只能看页面布局，按钮和筛选暂时不能用。文件有改动时，请刷新预览。'}
          {canCheck && ' 检查交互只在副本上操作，不调用 AI。'}
          {!history && reviewable && !runnable && !storageKey && ' 预览不会修改原项目。'}
        </span></p>}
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
            {adopted === view.slot ? <small>{badge}</small> : !adopted && recommended === view.slot ? <small>推荐</small> :
              !adopted && (improving ? preferred : codeChoice) === view.slot ? <small>{improving ? '建议先看' : 'AI 建议先看'}</small> : null}
          </button>)}
          <button type="button" aria-pressed={selectedSlot === ''} onClick={() => switchTo('')}>全部并排</button>
        </div>}
      </div>
      {tiny && <p className="preview-zoom-note">点击任一画面，放大试用</p>}
      {unavailable ? <details className="preview-missing" id={guidanceId}>
        <summary>查看原因</summary>
        {!views.length && <p>这次没有可预览的页面。</p>}
        {views.map(view => <p key={view.slot}>{versionName(view.slot)} · {view.error}</p>)}
      </details> : <div className={'preview-pair' + (trio ? ' preview-trio' : '') + (improving ? ' preview-improvement' : '')}
        data-mode={single || views.length === 1 ? 'single' : switchable ? 'grid' : 'partial'} data-mini={tiny || undefined}>
        {views.map(view => <article key={view.slot} data-slot={view.slot} aria-label={view.slot + ' · ' + view.name}
          data-inactive={(single && selectedSlot !== view.slot) || undefined}
          className={'preview-card' + (storageKey && favorite === view.slot ? ' preferred' : '') +
          (view.slot === 'C' ? ' preview-fused' : '') + (!adopted && recommended === view.slot ? ' preview-recommended' : '') +
          (adopted === view.slot ? ' preview-adopted' : '')}>
          <header>
            <strong>{versionName(view.slot)}</strong>
            <span className="preview-model" title={[view.name, view.entry].filter(Boolean).join(' · ')}>
              {view.name}{improving && adopted && adopted !== view.slot && view.slot !== views[0]?.slot && ' · 未采纳'}
            </span>
            {adopted === view.slot ? <span className="preview-pick">{badge}</span> :
              !adopted && recommended === view.slot ? <span className="preview-pick">AI 推荐</span> :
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
            <div className="preview-card-actions">
              {storageKey && <button type="button" className="preview-vote" aria-pressed={favorite === view.slot}
                onClick={() => prefer(view.slot)}><PreviewIcon name="heart"/>更喜欢 {view.slot}</button>}
              {!history && !view.partial && feedback?.open && feedback.slots.includes(view.slot) &&
                <button className="preview-vote" type="button" disabled={disabled} onClick={() => {
                  if (stage.focused) stage.exit();
                  feedback.open?.(view.slot);
                }}>{feedback.issues.includes(view.slot) ? '查看 ' + view.slot + ' 的问题' : '记录 ' + view.slot + ' 的试用结果'}</button>}
            </div>
          </> : <p className="preview-unavailable" role="status"><PreviewIcon name="page"/>
            {view.busy ? '正在载入页面…' : view.error ?? (start ? '点击「开始试用」打开页面' : '正在准备预览…')}
            {view.retry && <button type="button" className="secondary" onClick={view.retry}>重新读取修复前的页面</button>}</p>}
          {view.notice && <p className="preview-note" role="status">{view.notice}</p>}
        </article>)}
      </div>}
      {storageKey && any && <p className="preview-note" role="status">{favorite
        ? '你更喜欢方案 ' + favorite + ' 的外观。再点一次就能取消。' : '点「更喜欢」只记下你喜欢哪一版的外观。'}
        {demo ? '演示不会创建任务或调用 AI。' : '关掉标签页会清空偏好。试用和偏好都不会修改原项目。'}</p>}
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

function IterationPair({competition, items, refresh, adopted, preferred}: {
  competition: Competition; items: PreviewSource[]; refresh: () => void; adopted?: string; preferred?: string;
}) {
  const {views} = useViews(items, competition, true);
  // 查看基于已采纳版生成的新结果时，先展示修改后页面。采纳标识仍跟随真实记录。
  return <PreviewBoard improving refresh={refresh} adopted={adopted} preferred={preferred}
    initialSlot={adopted === items[0]?.slot ? items[1]?.slot : undefined}
    views={views.map((view, i) => ({...view, name: i === 0 ? '优化前' : '优化后'}))}/>;
}

const emptyPages: PreviewSource[] = [];
function RepairComparison({competition, current, start}: {competition: Competition; current: View; start?: () => void}) {
  const candidate = competition.candidates.find(item => item.slot === current.slot)!;
  const executionId = candidate.executions[0].id;
  const request = useMemo(() => repairComparison(competition.taskId, candidate.id, candidate.slot, executionId),
    [competition.taskId, candidate.id, candidate.slot, executionId]);
  const {items, error, refresh, refreshing} = useComparison(request);
  const {views} = useViews(items ?? emptyPages, competition, true);
  const original = views[0];
  const failure = error || original?.error;
  const before: View = {...original, name: original?.name ?? '', slot: '修复前', error: failure,
    busy: refreshing || (!original && !error) || original?.busy,
    retry: failure && !refreshing && !original?.page ? refresh : undefined};
  return <PreviewBoard comparing={current.slot} start={start}
    views={[before, {...current, slot: '当前版本'}]}/>;
}

function ReviewTools({children, busy, hasAdvice, paused}: {children: ReactNode; busy: boolean; hasAdvice: boolean; paused: boolean}) {
  const [open, setOpen] = useState(hasAdvice && !paused);
  const id = useId();
  useLayoutEffect(() => {
    if (paused && !busy) setOpen(false);
  }, [paused, busy]);
  // 正在准备材料或等待回答时保留停止入口。收起后仍保留已有建议和表单状态。
  return <section className="preview-review-tools">
    <button type="button" aria-expanded={open} aria-controls={id} disabled={busy}
      onClick={() => setOpen(!open)}>
      <span>{!hasAdvice ? '让 AI 帮我比较两版' : paused ? '查看之前的 AI 评审' : '查看 AI 的比较建议'}</span>
      <small>{open ? '收起' : '展开'}</small>
    </button>
    <div id={id} hidden={!open}>{children}</div>
  </section>;
}

// 代码和首屏回答的是不同问题。只有两份意见指向同一版，才把它们合成一个结论。
function pairOpinion(code: Advice | undefined, visual: PreviewReviews['visual']) {
  const implementation = code?.choice;
  const appearance = visual?.choice;
  const screen = visual?.size === 'phone' ? '历史首屏' : '电脑首屏';
  if (!visual) return code && !implementation ? 'AI 没选出更好的一版，建议用同一项操作试试两版。' : undefined;
  if (!code) return appearance ? '只看' + screen + '，AI 更看好方案 ' + appearance + '。'
    : '只看' + screen + '，AI 没选出更好的一版。';
  if (implementation && appearance) {
    return implementation === appearance ? '代码和' + screen + '两次评审都推荐方案 ' + implementation + '。'
      : '看代码，AI 更推荐 ' + implementation + '。看' + screen + '，AI 更推荐 ' + appearance + '。建议用同一项操作试试两版。';
  }
  if (implementation) return '代码更看好 ' + implementation + '，' + screen + '没分出高下。';
  if (appearance) return screen + '更看好 ' + appearance + '，代码没分出高下。';
  return '两次评审都没选出更好的一版，建议用同一项操作试试两版。';
}

export function LoadedPreview({response, competition, title, closed, busy, onBusy, disabled, refresh, tools, recorded, unfinished, onWebSelection, ...action}: PreviewProps & {
  response: PreviewResponse; refresh: () => void;
}) {
  const [advice, setAdvice] = useState<Advice>();
  const [visual, setVisual] = useState<PreviewReviews['visual']>();
  const [recommendation, setRecommendation] = useState<Recommendation>();
  const [manual, setManual] = useState<PageInspection>();
  const [checking, setChecking] = useState(false);
  const [comparing, compare] = useState('');
  const version = previewVersion(response.items);
  const inspected = inspectionVersion(response.items);
  const pair = !closed && !competition.acceptance && !competition.fusion;
  const automatic = pair && response.automatic?.version === inspected
    ? response.automatic : undefined;
  const fusion = competition.fusion?.kind === 'web' ? competition.fusion : undefined;
  const verified = fusion?.status === 'succeeded' && fusion.version && fusion.version === inspected ? fusion.checks : undefined;
  const report = manual ?? (verified ? {version:inspected,checks:verified} : pair ? response.automatic : undefined);
  const evidence = previewCheckEvidence(competition,response,report);
  const checks = evidence.mismatch ? undefined : report?.checks;
  const checked = checks?.every(item => item.ok);
  const issue = evidence.mismatch || evidence.issueSlots.length > 0;
  // 手动检查只更新报告，不能重启正在试用的组件。
  const {views, frames, start} = useViews(response.items, competition, !!checked && !manual);
  const repaired = competition.candidates.filter(item => item.kind === 'implementation' && item.executions.length === 2
    && !item.executions[1].recoveredFrom);
  const current = views.find(view => view.slot === comparing);
  const succeeded = competition.status === 'succeeded' && !!competition.finishedAt
    && competition.candidates.every(c => {
      const latest = c.executions.at(-1);
      return latest?.status === 'succeeded' && latest.slot === c.slot && !!latest.finishedAt;
    });
  // 由已保存的执行记录判断，服务重启后也不把未完成的产物当成通过评审的版本。
  const ready = pair && !current && response.items.length === 2 && !succeeded && matchesPreview(competition,response)
    ? views.find((view, i) => {
      const item = response.items[i];
      const last = competition.candidates[i].executions.at(-1);
      return !view.error && !('error' in item) && (view.page || item.componentId)
        && last?.status === 'succeeded' && last.finishedAt;
    }) : undefined;
  const incomplete = ready && competition.finishedAt && competition.candidates.find(c => {
    const last = c.executions.at(-1);
    return last?.finishedAt && last.status === 'failed';
  });
  const onlyReady = ready && incomplete && noOutputAfterExit(incomplete.executions.at(-1)) &&
    response.items.some(item => item.slot === incomplete.slot && 'error' in item) ? ready : undefined;
  const componentVersion = !issue && views.every(view => !view.error && !view.notice)
    && response.items.every(item => 'componentId' in item && item.componentId) ? version : undefined;
  // C 超时时没有成功复验的版本号。续跑绑定当前三份预览，同时核对当初用于融合的 A、B。
  const resumeFusion = !closed && !recorded && !current && fusion?.status === 'failed' && response.items.length === 3
    && matchesPreview(competition, response) && response.items[0].snapshotHash === fusion.sourceHashes.A
    && response.items[1].snapshotHash === fusion.sourceHashes.B && componentVersion;
  const complete = views.every(view => view.page) && succeeded;
  const canCompare = !recorded && !current && pair && !issue && succeeded && response.items.length === 2
    && response.items[0].slot === 'A' && response.items[1].slot === 'B' && matchesPreview(competition, response);
  const canFuse = canCompare && response.items.every(item => 'componentId' in item && item.componentId)
    && views.every(view => !view.error && !view.notice);
  const versionReady = !closed && !competition.acceptance && succeeded && !issue && fusion?.status === 'succeeded'
    && matchesPreview(competition, response)
    && verified?.length === 3 && response.items.length === 3 && response.items.every((item, i) =>
      item.slot === ['A', 'B', 'C'][i] && verified[i].slot === item.slot && 'componentId' in item && item.componentId);
  const canRecommend = versionReady && !current;
  const previous = recommendation ?? response.recommendation;
  const result = canRecommend && version && previous && matchesRecommendation(previous, version) ? previous : undefined;
  const recentCode = advice ?? response.reviews?.code ?? automatic?.advice;
  const recentVisual = visual ?? response.reviews?.visual;
  const code = currentAdvice(recentCode, version, ['A', 'B']);
  const review = recentVisual && ['desktop','phone'].includes(recentVisual.size)
    ? currentAdvice(recentVisual, version, ['A', 'B']) : undefined;
  const showPair = canCompare && version && (automatic || complete) && views.every(view => !view.error && !view.notice);
  const pairAdvice = showPair ? code : undefined;
  // 一版交互异常会阻止融合，但另一版的点评可能已经完成。仅回看同次检查的内容，不给预览添加推荐标记。
  const pastAdvice = !recorded && !current && !manual && succeeded && automatic && checks?.length === 2
    && checks.every(check => check.ok) && evidence.issueSlots.length === 1
    && response.items.every((item,i) => item.slot === ['A','B'][i])
    ? currentAdvice(automatic.advice,version,checks.filter(check => !cannotRecommend(check)).map(check => check.slot))
    : undefined;
  const pairVisual = showPair ? review : undefined;
  const opinion = pairOpinion(pairAdvice, pairVisual);
  const outdated = canCompare && version && ((recentCode && !code) || (recentVisual && !review));
  // 自动协作结束后还可以单独重新点评代码，后一次未必使用过本机检查记录。
  const original = !advice && automatic?.advice;
  const autoCode = !!(pairAdvice && original && pairAdvice.runId === original.runId && pairAdvice.choice === original.choice
    && pairAdvice.reason === original.reason && pairAdvice.caution === original.caution && pairAdvice.model === original.model);
  const locked = disabled || busy || checking;
  // 查看修复前的页面不改变当前任务的版本。只有切换任务、执行或文件快照才由 ResultActions 换一份状态。
  const choices = tools ? availableResults(competition, response.items) : undefined;
  const renderAdvice = (blocked: boolean, embedded = false) => canRecommend && version && <>
    <VisualAdvice recommend embedded={embedded} key={version}
      competition={competition} version={version} disabled={blocked} busy={busy} onBusy={onBusy}
      previous={result} onAdvice={setRecommendation}/>
    {!embedded && !busy && previous && <p className="preview-note">{!result ? '上次的综合评审和这三版对不上，已隐藏。'
      : result.choice ? '可以先试方案 ' + result.choice + '。AI 的建议不会替你做选择。'
      : '用同一项操作试试三版，看看哪版更顺手。'}</p>}
  </>;
  const localResults = checks && <>
    <InteractionResults checks={checks}/>
    <p className="preview-note">{checkNote}</p>
  </>;
  function reviewNotice(links?:TrialLinks) {
    if (!links || !(pairAdvice || pairVisual)) return;
    if (links.history) return '以下是当时的评审，只供回看。';
    const picks = [pairAdvice?.choice, pairVisual?.choice];
    if (picks.some(slot => slot && links.issues.includes(slot))) {
      return '你在试用时发现了问题，先核对实际效果，再参考之前的 AI 意见。';
    }
    const reported = links.assistantIssues?.filter(slot => picks.includes(slot));
    if (reported?.length) return '方案 ' + reported.join('、') + ' 的助手提到有检查没通过。请先核对助手说明，再参考之前的评审。';
    const pending = links.cautions?.filter(slot => picks.includes(slot));
    if (pending?.length) return '方案 ' + pending.join('、') + ' 的本机检查结果还要核对，暂不推荐。可以展开查看之前的评审。';
  }
  const pastCode = pairAdvice?.choice ? '当时的代码评审倾向方案 ' + pairAdvice.choice : '当时的代码评审没分出高下';
  const summary = (past = false) => evidence.mismatch ? <p className="warning" role="status">方案变了，请刷新预览。已隐藏对不上的网页检查记录。</p>
    : verified && !issue ? <details className="trio-checks" aria-label="融合后复查结果">
      <summary>三版都能显示 · 看看工作台试了哪些操作</summary>
      {localResults}
    </details> : checks && <section className="decision-brief" aria-label={verified ? '融合后复查结果' : automatic ? '自动协作结果' : '本机试用结果'}>
      {automatic && pairAdvice ? <AdviceResult advice={pairAdvice} automatic={autoCode} web headline={past ? pastCode : opinion}/> :
        <h3>{!checked ? '部分页面没有正常显示' : issue ? '有些操作还需要你试一下' :
        automatic ? '两版都能显示，试试哪版更顺手' : '本机试用结果'}</h3>}
      {automatic?.beforeRepair && <RepairSummary before={automatic.beforeRepair} after={automatic.checks}/>}
      {automatic && !issue ? <details className="trio-checks">
        <summary>{pairAdvice && '两版都能显示 · '}看看工作台试了哪些操作</summary>
        {localResults}
      </details> : localResults}
      {pastAdvice && <WebAdviceDetails title="查看这次的 AI 点评" advice={pastAdvice}
        note="点评依据代码和本机检查记录。请先核对上面有问题的操作。"/>}
    </section>;
  const renderBoards = (blocked: boolean, adopted?: string, feedback?:TrialLinks) => <>
    {!!repaired.length && <div className="local-check" role="group" aria-label="修复版本">
      {repaired.map(item => <button key={item.id} type="button" className="secondary" disabled={current ? locked : blocked}
        aria-pressed={item.slot === comparing} onClick={() => compare(item.slot === comparing ? '' : item.slot)}>
        {comparing === item.slot ? '返回方案对比' : '对比 ' + item.slot + ' 修复前后'}
      </button>)}
      <span>原版是修复前保存的页面，当前版本是项目副本里的页面。</span>
    </div>}
    {current ? <RepairComparison key={current.slot} competition={competition} current={current} start={start}/>
      : <PreviewBoard views={onlyReady ? [onlyReady] : views} start={start} checkItems={checks ? undefined : response.items} recommended={result?.choice}
        changedFusion={fusion?.status === 'succeeded' && !!fusion.version && !verified && !evidence.mismatch}
        adopted={adopted} preferred={pairVisual ? undefined : pairAdvice?.choice ?? undefined}
        onChecks={checks => setManual({version:inspected,checks})} onChecking={setChecking}
        storageKey={!closed && !recorded && version && complete && !response.versions ? 'agent-workspace.preview.' + version : undefined}
        refresh={refresh} disabled={blocked} reviewable={!!choices?.length} feedback={feedback}/>}
  </>;
  const renderComparison = (links?:TrialLinks) => {
    if (current) return renderBoards(locked,undefined,links);
    const notice = reviewNotice(links);
    return <>
      {notice ? <p className="preview-opinion" role="status">{notice}</p>
        : opinion && !(automatic && pairAdvice) && <p className="preview-opinion" role="status">{opinion}</p>}
      {notice && automatic && pairAdvice ? <details className="trio-checks"><summary>查看之前的评审和检查记录</summary>{summary(true)}</details> : summary()}
      {renderBoards(locked,undefined,links)}
    </>;
  };
  if (versionReady && version && response.versions) return <VersionWorkspace key={version}
    taskId={competition.taskId} title={title} competitionId={competition.id} version={version} initial={response.versions} originalPages={response.items}
    originalChecks={checks} originalLayouts={result?.size === 'layout' ? result.layouts : undefined}
    originalFrame={slot => {
      const item = response.items.find(item => item.slot === slot);
      return item && 'componentId' in item && item.componentId ? frames[item.componentId] : undefined;
    }}
    recommended={result?.choice} disabled={locked || !!current} onBusy={onBusy} renderAdvice={renderAdvice} onWebSelection={onWebSelection}
    renderOriginals={(blocked, adopted) => <>{!current && summary()}{renderBoards(blocked, adopted)}</>}
    renderPair={(items, reload, adopted, preferred) => <IterationPair key={items[0].componentId} items={items} competition={competition}
      refresh={reload} adopted={adopted} preferred={preferred}/>}/>;
  const afterReview = (links?:TrialLinks) => {
    const paused = !!reviewNotice(links);
    return <>
      {canFuse && version && <WebFusion key={version} {...action} competitionId={competition.id} version={version}
        reviews={{code, visual: review}} disabled={locked}/>}
      {canCompare && complete && version && <ReviewTools key={'reviews-' + version} busy={busy} paused={paused}
        hasAdvice={!!review || !!(!automatic && pairAdvice)}>
        {paused && review && <section className="decision-brief" aria-label="之前的视觉评审">
          <h3>{review.choice ? '当时的视觉评审倾向方案 ' + review.choice : '当时的视觉评审没分出高下'}</h3>
          <WebAdviceDetails advice={review} note={review.size === 'phone' ? '只看了历史首屏截图。' : '只看了电脑首屏截图。'}/>
        </section>}
        <VisualAdvice competition={competition} version={version} disabled={locked} busy={busy} onBusy={onBusy}
          previous={paused ? undefined : review} onAdvice={setVisual}/>
        {!automatic && pairAdvice && <section className="decision-brief" aria-label="网页技术点评">
          <h3>代码建议</h3>
          <AdviceResult advice={pairAdvice} web headline={paused ? pastCode : pairVisual ?
            (pairAdvice.choice ? '只看代码，更推荐方案 ' + pairAdvice.choice : '只看代码，没分出高下') : undefined}/>
        </section>}
        {!code && <AdviceBox web enabled
          headline="想知道哪版代码更可靠？" detail="AI 会对比两版代码，找出可能的问题。它看不到页面长什么样，也不会实际测试功能。"
          version={version} eligible={views.map(view => view.slot)} competition={competition} disabled={locked}
          busy={busy} onBusy={onBusy} onAdvice={setAdvice}/>}
      </ReviewTools>}
    </>;
  };
  return <>
    {renderAdvice(locked)}
    {!recorded && ready && incomplete ? <RecoveryPrompt key={componentVersion} stage="pair" competition={competition} ready={ready.slot} failed={incomplete.slot} empty={!!onlyReady}
      staticOnly={!ready.page?.trial && !response.items.some(item => item.slot === ready.slot && 'componentId' in item && item.componentId)}
      version={componentVersion} disabled={locked} onBusy={onBusy}/>
      : resumeFusion ? <RecoveryPrompt key={resumeFusion} stage="fusion" competition={competition} version={resumeFusion}
        disabled={locked} onBusy={onBusy} fallback={unfinished?.(false)}/> : unfinished?.(!!current)}
    {outdated && <p className="preview-note">有一条评审和当前版本对不上，已隐藏。</p>}
    {tools && choices ? <ResultActions {...tools} competition={competition} taskId={competition.taskId} disabled={locked} comparingRepair={!!current}
      previewEvidence={{...evidence,code:pairAdvice?.choice,visual:pairVisual?.choice}} afterReview={afterReview}
      reports={response.localReports} priorReports={response.priorReports} choices={choices}>
      {renderComparison}
    </ResultActions> : <>{renderComparison()}{afterReview()}</>}
  </>;
}
