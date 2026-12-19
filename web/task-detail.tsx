import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Project, type Session } from './api';
import { AgentContext, executionAgentId, useDefaultAgent } from './agents';
import { FileLocation } from './result-files';
import { CompareStart } from './manual-approval';
import { readChatModelPreferences } from './chat-model-preferences';
import { PairPanel } from './pair';
import { remainingFeedback } from './repair-plan';
import type { AppliedRepair, FollowUpSource } from '../shared/follow-up';
import { RepairStart } from './repair-follow-up';
import { pairActive, type PairRun } from '../shared/pair';
import type { TaskWorkspace, HandoffTarget } from '../server/task-store';
import type { Task } from './task-history';
import { MethodChoice, PrepareCopies, StopExecution, TaskBrief, UnfinishedPlans, getUnfinishedPlans, readChatMode, rememberChatMode,
  readTaskSetup, taskMethod, type WorkMode } from './task-flow';
import { TestCoverage } from './test-coverage';
import type { TestInventory } from '../shared/test-inventory';
import { inProgress, type AutomaticStatus } from '../shared/automatic';
import type { WebVersions } from '../shared/web-versions';
import { AutomaticProgress, GenerationRecap, ManualProgress, OptimizationLine } from './task-progress';
import { taskName } from './task-notices';
import { useManualTracking, useViewedTask } from './use-task-notices';
import type { Competition, Review } from '../server/competition-store';
import type { AcceptanceRun, AcceptanceSuite } from '../shared/acceptance';
import type { Advice } from '../shared/advice';
import { AcceptancePanel, Evidence, defaultSuite } from './acceptance';
import { CandidateResult, FileComparison } from './candidates';
import { conclusion, currentAdvice, Decision } from './decision';
import { Outcome } from './outcome';
import { hasWebChanges, WebPreview } from './preview-entry';
import { FusionForm, laneInProgress } from './fusion';
import { ReviewForm, ReviewRecord } from './review';
import { MergePanel } from './merge';
import { dateFormat, taskPath, useDraft, useTaskResource, useTaskAction, useTaskPolling, type useTaskInfo } from './task-hooks';

type CompetitionResponse = {competition: Competition | null; pair?: PairRun; testInventory?: TestInventory;
  continuation?: FollowUpSource; appliedRepair?: AppliedRepair};
type TaskBindings = {task: Task; update: (task: Task) => void; refresh: () => void};
const targets: Record<HandoffTarget, string> = {A: '只给 A', B: '只给 B', both: 'A 和 B'};

type ProgressRead = Pick<ReturnType<typeof useTaskResource>, 'error' | 'retryAfter' | 'refresh'>;

// 任务信息和执行记录独立读取。即使首个请求失败、还不知道是否在执行，也能恢复。
function useProgressPolling(active: boolean, {error, retryAfter, refresh}: ProgressRead, delay = 1800) {
  useTaskPolling(error ? !!retryAfter : active, refresh, retryAfter ?? delay);
}

function ReadWarning({label, resource}: {label: string; resource: ProgressRead}) {
  const {error, retryAfter, refresh} = resource;
  return <div className="warning progress-read" role="alert">
    <div>{retryAfter ? <>
      <strong>暂时无法读取{label}。</strong>工作台会自动重试读取，不会重新启动助手。
      <details><summary>查看原因</summary>{error}</details>
    </> : error}</div>
    <button type="button" onClick={refresh}>重新读取</button>
  </div>;
}

type CopyCheck = {head:string; changedFiles:string[]} | {error:string};

export function WorkspaceCard({item, check, refresh, ask, busy, error}: {
  item:TaskWorkspace; check?:CopyCheck; refresh:()=>void; ask?:()=>void; busy:boolean; error:string;
}) {
  const inspection = check && 'head' in check ? check : undefined;
  return <article className="task-worktree" aria-label={'项目副本 ' + item.slot}>
    <h4 className="copy-heading">项目副本 {item.slot}
      <span role="status" data-available={check && !!inspection}>
        {!check ? '正在检查…' : inspection ? '可用' : '暂时无法使用'}
      </span>
    </h4>
    {check && 'error' in check && <>
      <p className="warning" role="alert">{check.error}</p>
      <p className="quiet">可在左栏「本地项目」旁点「管理」，进入「任务副本」核对位置和可恢复的版本。</p>
    </>}
    <dl className="task-meta">
      <dt>分支</dt><dd><code>{item.branch}</code></dd><dt>目录</dt><dd><code>{item.path}</code></dd>
      {inspection && <><dt>当前提交</dt><dd><code>{inspection.head}</code></dd></>}
    </dl>
    <div className="task-actions">
      <button type="button" className="secondary" disabled={busy || !check} onClick={refresh}>
        {inspection ? '刷新改动' : '重新检查'}</button>
      <button type="button" className="secondary" disabled={busy || !inspection || !ask} onClick={ask}>问问 AI，不改文件</button>
    </div>
    {inspection && (inspection.changedFiles.length
      ? <ul className="task-files">{inspection.changedFiles.map(file => <li key={file}><code>{file}</code></li>)}</ul>
      : <p className="quiet">这份副本没有改动。</p>)}
    {error && <p className="warning" role="alert">{error}</p>}
  </article>;
}

function WorkspaceCheck({item, id, onSession}: {item: TaskWorkspace; id: string; onSession: (s: Session) => void}) {
  const agent = useDefaultAgent();
  const [check, setCheck] = useState<CopyCheck>();
  const {busy, error, run, clearError} = useTaskAction();
  const base = taskPath(id) + '/workspaces/' + item.slot;
  // 副本可能在任务完成后被移走。只在展开或手动刷新时分别核对，避免随任务轮询反复扫描 Git。
  useEffect(() => {
    if (check) return;
    const controller = new AbortController();
    void api<CopyCheck>(base, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setCheck(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setCheck({error:reason instanceof Error ? reason.message : '无法检查这个副本。'});
    });
    return () => controller.abort();
  }, [base, check]);
  return <WorkspaceCard item={item} check={check} busy={busy} error={error}
    refresh={() => {clearError(); setCheck(undefined);}}
    ask={agent?.installed && agent.capabilities.readOnly && check && 'head' in check
      ? () => void run(() => api<Session>(base + '/session', {}), onSession, () => setCheck(undefined)) : undefined}/>;
}

function TaskWorkspaces({task, onSession}: {task:Task; onSession:(s:Session)=>void}) {
  const [open, setOpen] = useState(false);
  return <details className="task-extra" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看项目副本和改动的文件</summary>
    {open && <div className="worktree-grid competition-grid">{task.workspaces.map(item =>
      <WorkspaceCheck key={item.slot} item={item} id={task.id} onSession={onSession}/>)}</div>}
  </details>;
}

function ArchivedRun({path}: {path: string}) {
  const {data, error, refresh} = useTaskResource<{run: AcceptanceRun; review?: Review; reviews?: Review[]}>(path);
  return <>
    {error && <div className="warning" role="alert">{error}<button onClick={refresh}>重试</button></div>}
    {!data && !error && <p role="status">正在读取历史验收…</p>}
    {data && <Evidence run={data.run} archived/>}
    {data?.review && <ReviewRecord review={data.review} archived/>}
    {data?.reviews && data.reviews.length > 1 && <details className="acceptance-results">
      <summary>此前的审查记录（{data.reviews.length - 1}）</summary>
      {data.reviews.slice(0, -1).reverse().map(review => <ReviewRecord key={review.id} review={review} archived/>)}
    </details>}
  </>;
}

function TaskCompetition({task, update: updateTask, refresh: refreshTask, openTask, onWebSelection, taskStale}: TaskBindings & {
  openTask: (id: string) => void; onWebSelection: (taskId?: string) => void; taskStale:boolean;
}) {
  const {id} = task;
  const remaining = remainingFeedback(task);
  const path = taskPath(id) + '/competition';
  const resource = useTaskResource<CompetitionResponse>(path);
  const {data, error: readError, refresh, update, syncedAt} = resource;
  const [stopId, setStopId] = useState<string>();
  const {busy, error, run} = useTaskAction();
  const acceptance = useTaskAction();
  const fusionAction = useTaskAction();
  const review = useTaskAction();
  const handoff = useTaskAction();
  const [mergePending, setMergePending] = useState(false);
  const [syncingMerge, setSyncingMerge] = useState(false);
  const [historyId, setHistoryId] = useState('');
  const [asking, setAsking] = useState(false);
  const [advice, setAdvice] = useState<Advice>();
  const competition = data?.competition;
  const directory = useContext(AgentContext);
  const canStartSolo = directory?.canStartSolo === true;
  const [mode, setMode] = useState<WorkMode>();
  // 三种分工共用同一份初始选择。任务内调模型不改聊天偏好，刷新任务资料也不重置选择。
  const [preferences] = useState(() => task.automatic ? undefined : {models: readChatModelPreferences(), ...readTaskSetup(task)});
  const [compareRepair, setCompareRepair] = useState(preferences?.compareRepair ?? true);
  const [pairBusy, setPairBusy] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const executionDetails = useRef<HTMLDetailsElement>(null);
  function inspectChanges() {
    const details = executionDetails.current;
    if (!details) return;
    details.open = true;
    details.querySelector('summary')?.focus({preventScroll:true});
    details.scrollIntoView({block:'start'});
  }
  const choose = data && !competition && !data.pair && !task.automatic && !data.continuation;
  const chat = choose && !data.appliedRepair ? preferences : undefined;
  // 只为原分工预填保存的型号。换分工后各自选择，聊天偏好不受影响。
  function modelPreset(kind: WorkMode) {
    return chat?.saved?.mode === kind ? {...chat.saved.models, savedForTask:true} : chat?.models;
  }
  const suggestion = useMemo(() => taskMethod(task.goal, chat?.mode), [task.goal, chat?.mode]);
  const selected = data?.pair ? data.pair.mode ?? 'pair' : data?.continuation ? 'pair' : mode ?? suggestion.mode;
  const showPair = !!data?.pair || !!data?.continuation || (choose && selected !== 'compare');
  const track = useManualTracking(task, data);
  // 启动回执到达时页面可能已切走。只登记执行，不从回调切换当前项目。
  async function startRun(url: string, request: unknown) {
    const result = await api<CompetitionResponse>(url, request);
    track(result);
    return result;
  }
  const closed = !!competition?.merge || ['merged', 'rolled_back', 'merge_interrupted'].includes(competition?.workflow ?? '');
  const merging = mergePending || syncingMerge;
  // 确认请求会先返回本地回执。等任务记录刷新后，才能依据最新状态开放其他操作。
  const refreshAfterMerge = useCallback(() => {
    setSyncingMerge(true);
    void refresh();
  }, [refresh]);
  useEffect(() => { setSyncingMerge(false); }, [data, readError]);
  const active = !closed && (competition?.status === 'running' || competition?.status === 'cancelling');
  const fusion = competition?.fusion;
  const saved = competition?.acceptance;
  const fusionPath = taskPath(id) + '/fusion';
  const fusing = laneInProgress(fusion);
  const checking = !closed && competition?.workflow === 'verifying';
  const polling = !closed && (active || fusing || checking);
  const canReview = !closed && !polling && saved && saved.id !== fusion?.baseRunId;
  const decision = canReview && !readError && competition ? conclusion(competition) : null;
  const currentOpinion = decision?.canAsk ? currentAdvice(advice, saved?.id, decision.passed.map(item => item.slot)) : undefined;
  const candidates = competition?.candidates ?? [];
  const implementations = candidates.filter(item => item.kind === 'implementation');
  const needsCheck = !saved || saved.legacy || saved.id === fusion?.baseRunId;
  const direct = competition?.finishedAt && !closed && !saved && !polling && !competition.review &&
    !competition.history?.length && !fusion && !task.automatic &&
    candidates.some(c => c.executions.at(-1)?.status === 'succeeded' && c.executions.at(-1)?.files.length);
  const hasPreview = competition && !polling && hasWebChanges(competition, !!direct);
  const showResults = !polling && !historyId && !readError && !closed && !recorded;
  const problems = competition && showResults ? getUnfinishedPlans(id, competition) : undefined;
  // 没有网页可预览时也要先说明哪版中断了。已完成的版本和能复测的文件仍可按原流程操作。
  const fileProblems = !hasPreview && needsCheck ? problems : undefined;
  const showExecutions = showResults && !direct && !hasPreview && !fileProblems && (needsCheck || candidates.some(item => item.executions.at(-1)?.error));
  const executionCards = <div className="worktree-grid competition-grid">{candidates.map(item =>
    <CandidateResult candidate={item} fusion={item.slot === fusion?.slot ? fusion : undefined} key={item.id}
      errorReported={fileProblems?.issues.some(lane => lane.execution?.id === item.executions.at(-1)?.id)}/>)}</div>;
  const suite = competition && defaultSuite(competition);
  const unavailable = taskStale || !!readError;
  const locked = merging || unavailable || asking || acceptance.busy || checking || fusing || fusionAction.busy || review.busy;
  function check(suite: AcceptanceSuite, expectedRunId: string | null, done?: () => void) {
    if (!competition || closed || locked || active) return;
    void acceptance.run(() => api<CompetitionResponse>(taskPath(id) + '/acceptance', {
      competitionId: competition.id, suite, expectedRunId, confirmRun: true,
    }), value => { update(value); done?.(); }, refresh);
  }
  const setupLocked = busy || pairBusy || unavailable || handoff.busy;
  const canStop = (item: typeof candidates[number]) => {
    const execution = item.executions.at(-1);
    return execution && directory?.agents.some(agent => agent.id === executionAgentId(execution) && agent.capabilities.cancellation);
  };
  useProgressPolling(polling || pairActive(data?.pair?.stage), resource, 1500);
  // 只有本轮发出的停止请求才覆盖进度。启动或其他轮次的回执不表示正在停止。
  async function requestStop(runId: string, submit: () => Promise<void>) {
    setStopId(runId);
    try { await submit(); }
    finally { setStopId(current => current === runId ? undefined : current); }
  }
  const requestingStop = !!stopId && ((active && stopId === competition?.id) || (fusing && stopId === fusion?.id));
  const mergePanel = competition && <MergePanel competition={competition} onRefresh={refreshAfterMerge} onBusy={setMergePending}
    disabled={locked || busy || handoff.busy}/>;
  return <>
    <section className="task-main">
      {readError && <ReadWarning label="执行记录" resource={resource}/>}
      {error && <p className="warning" role="alert">{error}</p>}
      {!data && !readError && <p className="quiet" role="status">正在读取执行记录…</p>}
      {choose && data.appliedRepair && <RepairStart repair={data.appliedRepair} openTask={openTask} disabled={setupLocked}/>}
      {data && !readError && !competition && !data.pair &&
        <TestCoverage inventory={data.testInventory} refresh={refresh}/>}
      {choose && <MethodChoice mode={selected} compareRepair={compareRepair} choose={next => {
        setMode(next);
        if (chat) rememberChatMode(task, next, compareRepair);
      }} disabled={setupLocked} advice={suggestion} canStartSolo={canStartSolo}/>}
      {/* 切换方式保留各自配置，已有执行和接着改的任务始终以服务端记录为准。 */}
      {(choose || showPair) && (['solo', 'pair'] as const).map(kind => {
        if (!choose && selected !== kind) return null;
        const hidden = selected !== kind;
        return <div key={kind} hidden={hidden}>
          <PairPanel taskId={id} projectId={task.projectId} pair={data?.pair ?? null} refresh={refresh} onBusy={setPairBusy} onStarted={track}
            testInventory={data?.testInventory} solo={kind === 'solo'} remaining={remaining} chatModels={modelPreset(kind)} unavailable={unavailable} syncedAt={syncedAt}
            openTask={openTask} continuation={data?.continuation} appliedRepair={data?.appliedRepair}
            disabled={hidden || unavailable || handoff.busy || busy} workspace={task.workspaces.find(item => item.slot === 'A')?.path ?? ''}/>
        </div>;
      })}
      {data && !competition && (choose || !showPair) && <CompareStart chatModels={modelPreset('compare')} hidden={!!showPair}
        repairChoice={{enabled:compareRepair, change:enabled => {
          setCompareRepair(enabled);
          if (chat) rememberChatMode(task, selected, enabled);
        }}}
        disabled={setupLocked} busy={busy} start={(assignments, confirmRepair) => void run(() => startRun(path, {
          confirmWrite: true, confirmRepair, assignments,
        }), update, refresh)}/>}
      {competition && <>
        {!closed && fusion && fusionAction.error && <p className="warning" role="alert">{fusionAction.error}</p>}
        {/* 查看旧验收记录时，也要能看见并停止当前的执行。停止请求始终绑定最新执行。 */}
        {polling && <ManualProgress taskId={id} competition={competition} unavailable={unavailable} syncedAt={syncedAt}
          requestingStop={requestingStop}>
          {active && <StopExecution label="停止本轮协作" cancelling={competition.status === 'cancelling' || stopId === competition.id}
            disabled={busy || !implementations.every(canStop)}
            stop={() => requestStop(competition.id, () => run(() => api<CompetitionResponse>(path + '/cancel', {}), update, refresh))}/>}
          {(fusion?.status === 'running' || fusion?.status === 'cancelling') &&
            <StopExecution label="停止融合 C" cancelling={fusion.status === 'cancelling' || stopId === fusion.id}
              disabled={fusionAction.busy || !candidates.some(item => item.slot === fusion.slot && canStop(item))}
              stop={() => requestStop(fusion.id, () => fusionAction.run(() => api<CompetitionResponse>(fusionPath + '/cancel', {fusionId: fusion.id}), update, refresh))}/>}
        </ManualProgress>}
        {historyId && <div className="task-actions" role="status">你在查看一轮旧的检查记录。
          <button className="secondary" onClick={() => setHistoryId('')}>回到最新结果</button>
        </div>}
        {!historyId && <>
          {fileProblems && <UnfinishedPlans {...fileProblems} onInspect={inspectChanges}/>}
          {closed && mergePanel}
          {(hasPreview || direct) && <WebPreview key={[competition.id, saved?.id, ...candidates.map(c => c.executions.at(-1)?.id)].join('.')}
            onWebSelection={unavailable ? undefined : onWebSelection}
            unfinished={hasPreview && problems ? awaitingPreview =>
              <UnfinishedPlans {...problems} awaitingPreview={awaitingPreview} onInspect={inspectChanges}/> : undefined}
            tools={direct ? {openTask, remaining, projectId: task.projectId, testInventory: data?.testInventory,
              source:data?.appliedRepair, baseline:data?.appliedRepair?.baseline,
              onBusy: setMergePending, onRecorded: () => setRecorded(true)} : undefined}
            actionsOnly={!hasPreview} recorded={recorded}
            competition={competition} title={taskName(task)} closed={closed} busy={asking} onBusy={setAsking} disabled={locked || handoff.busy}
            starting={fusionAction.busy} startError={fusionAction.error}
            onStart={request => void fusionAction.run(
              () => startRun(taskPath(id) + '/preview/fusion', request), update, refresh)}/>}
          {showResults && !direct && !task.automatic && fusion?.kind !== 'web' && needsCheck && ((!hasPreview && !fileProblems) || suite) && <div className="decision-brief">
            <h3>{saved?.legacy ? '旧记录需要重新检查' : suite ? '用相同的例子对比各版函数' : '先看看各方案做了什么'}</h3>
            {suite ? <>
              <p>用同样的 {suite.cases.length} 个示例检查 {candidates.map(item => item.slot).join('、')}，完成后可对照结果。只在本机运行，不消耗模型额度。</p>
              <div className="task-actions"><button className="primary" disabled={locked} onClick={() => check(suite, saved?.id ?? null)}>
                {acceptance.busy ? '正在检查…' : '开始本地检查'}</button></div>
            </> : <p>当前没有可直接运行的函数示例。下方可以查看每版的说明和文件改动。要对比网页外观，可以在新建任务时加入网页预览要求。</p>}
          </div>}
          {canReview && !saved.legacy && <Decision key={saved.id} competition={competition}
            disabled={locked || handoff.busy} busy={asking} onBusy={setAsking} advice={currentOpinion} onAdvice={setAdvice}/>}
          {(closed || canReview) && <Outcome competition={competition}/>}
          {canReview && !saved.legacy && <ReviewForm key={saved.id + '.' + (competition.review?.id ?? '')}
            run={saved} competition={competition} disabled={locked} busy={review.busy} error={review.error}
            recommended={currentOpinion?.choice ?? null}
            onChoose={choice => void review.run(() => api<CompetitionResponse>(taskPath(id) + '/review', {
              competitionId: competition.id, expectedRunId: saved.id, expectedReviewId: competition.review?.id ?? null, choice,
            }), update, refresh)}>
            {mergePanel}
          </ReviewForm>}
          {!closed && !fusion && competition.status === 'succeeded' && saved && !needsCheck && <details className="fusion-option">
            <summary>想把两版的优点合在一起？生成方案 C</summary>
            <FusionForm run={saved} disabled={locked} busy={fusionAction.busy}
              error={fusionAction.error} onStart={(keepA, keepB, expectedRunId, assignment) => {
                void fusionAction.run(() => startRun(fusionPath, {
                  competitionId: competition.id, expectedRunId, keepA, keepB, assignment, confirmWrite: true,
                }), update, refresh);
              }}/>
          </details>}
          {showExecutions && executionCards}
          {showResults && !showExecutions && !fileProblems && !direct &&
            <GenerationRecap taskId={id} competition={competition}/>}
          {acceptance.error && needsCheck && <p className="warning" role="alert">{acceptance.error}</p>}
        </>}
        {!recorded && !active && fusion?.kind !== 'web' && <details className="task-extra" onToggle={event => {
          if (!event.currentTarget.open && historyId) setHistoryId('');
        }}>
          <summary>{closed ? '之前检查了什么，选了哪版' : saved ? '查看检查记录或再测一次'
            : direct && suite ? '更多选项 · 用同一组示例单独对比函数' : '更多选项 · 自己添加检查用的例子'}</summary>
          <AcceptancePanel key={competition.id} competition={competition} busy={acceptance.busy || checking}
            historyId={historyId} onHistory={setHistoryId} readOnly={closed} historyLocked={merging || asking}
            disabled={closed || locked} error={needsCheck ? '' : acceptance.error} onRun={check}>
            {historyId && <ArchivedRun key={historyId} path={taskPath(id) + '/acceptance/' + encodeURIComponent(historyId)}/>}
          </AcceptancePanel>
          {!historyId && closed && competition.review && <ReviewRecord review={competition.review} archived={false}/>}
        </details>}
        {!historyId && <details className="task-extra" ref={executionDetails}>
          <summary>看改了哪些代码、用了多少额度</summary>
          {direct && hasPreview && showResults && <GenerationRecap taskId={id} competition={competition}/>}
          {competition.handoffRevision != null && <p className="competition-model">共同交接 v{competition.handoffRevision}</p>}
          {!showExecutions && executionCards}
          <FileComparison key={competition.id + '.files'} competition={competition}/>
        </details>}
      </>}
    </section>
    {((!recorded && !closed && !data?.pair && !competition?.finishedAt) || task.handoffs.length > 0) && <details className="task-extra">
      <summary>{recorded || closed || data?.pair || competition?.finishedAt ? '之前给 AI 的补充说明' : '给 AI 补充说明'}</summary>
      <TaskHandoffs task={task} update={updateTask} refresh={refreshTask} action={handoff}
        readOnly={recorded || closed || !!data?.pair || !!competition?.finishedAt} disabled={!data || setupLocked || merging || asking || fusionAction.busy || fusing}/>
    </details>}
  </>;
}

function TaskHandoffs({task, update, refresh, action, readOnly, disabled}: TaskBindings & {
  action: ReturnType<typeof useTaskAction>; readOnly: boolean; disabled: boolean;
}) {
  const [text, setText] = useDraft(task.id + '.handoff');
  const [target, setTarget] = useDraft(task.id + '.target', 'both');
  const [base, setBase] = useDraft(task.id + '.revision');
  const {busy, error, run} = action;
  const sorted = [...task.handoffs].sort((a, b) => b.revision - a.revision);
  const latest = sorted[0]?.revision ?? 0;
  const stale = !!text.trim() && base !== '' && Number(base) !== latest;
  if (readOnly && !sorted.length) return null;
  return <section className="task-section"><h3>补充说明</h3>
    {sorted.length > 0 && <div className="handoff-history">{sorted.map(handoff =>
      <details key={handoff.revision}><summary><strong>v{handoff.revision}</strong> · {targets[handoff.target]}<time>{dateFormat.format(new Date(handoff.createdAt))}</time></summary>
        <p className="task-prose">{handoff.text}</p><dl className="task-meta"><dt>Markdown</dt><dd><code>{handoff.markdownPath}</code></dd><dt>JSON</dt><dd><code>{handoff.jsonPath}</code></dd></dl>
      </details>)}</div>}
    {!readOnly && <form className="task-form handoff-form" onSubmit={e => {
      e.preventDefault();
      if (disabled || stale || !text.trim()) return;
      void run(() => api<Task>(taskPath(task.id) + '/handoffs', {target, text, expectedRevision: base ? Number(base) : latest}),
        result => { update(result); setText(''); setBase(''); }, refresh);
    }}>
      <label>发给谁<select value={target} disabled={busy} onChange={e => setTarget(e.target.value)}>
        <option value="both">A 和 B</option><option value="A">只给 A</option><option value="B">只给 B</option>
      </select></label>
      <p className="quiet">{target === 'both'
        ? '开始协作时只会带上最新一条给「A 和 B」的说明。需要保留的内容，请一起写进这条。'
        : '单独写给一位助手的说明只用于对应副本的聊天。要让这次协作用上它，请选「A 和 B」。'}</p>
      <label>还要注意什么？<textarea rows={3} value={text} required disabled={busy} onChange={e => {
        if (!text.trim() || base === '') setBase(String(latest));
        setText(e.target.value);
      }} placeholder="记录已完成事项、待处理问题和相关文件。"/></label>
      {error && <p className="warning" role="alert">{error}</p>}
      {stale && <div className="warning" role="alert">刚刚有了新的补充说明，请先看上面的第 {latest} 条。<button type="button" onClick={() => setBase(String(latest))}>我看过了</button></div>}
      <button className="primary" disabled={disabled || busy || stale || !text.trim()}>{busy ? '正在保存…' : '保存补充说明'}</button>
    </form>}
  </section>;
}

function ActiveOptimization({id}: {id: string}) {
  const {data, error, refresh} = useTaskResource<{versions: WebVersions}>(taskPath(id) + '/preview/versions');
  useTaskPolling(true, refresh, 2000);
  if (error) return <p role="status" className="quiet">暂时无法读取优化进度，稍后自动更新。</p>;
  return data && <OptimizationLine versions={data.versions}/>;
}

function LiveTask({id, status, busy, cancel, stale, syncedAt}: {
  id: string; status: AutomaticStatus; busy: boolean; cancel: () => void; stale: boolean; syncedAt?: number;
}) {
  const resource = useTaskResource<CompetitionResponse>(taskPath(id) + '/competition');
  const {data, error, refresh, syncedAt: lanesSyncedAt} = resource;
  const record = data?.competition;
  const {stage} = status;
  // 工作台广播、阶段回执和执行记录各自到达。阶段交接时主动对齐，读完整份结果后停止重复拉取改动内容。
  const lastStage = useRef(stage);
  useEffect(() => {
    if (lastStage.current === stage) return;
    lastStage.current = stage;
    void refresh();
  }, [stage, refresh]);
  const writing = ['implementing', 'repairing', 'fusing', 'stopping'].includes(stage);
  const pending = (stage !== 'preparing' && !record) || record?.status === 'running'
    || record?.status === 'cancelling' || laneInProgress(record?.fusion)
    || (stage === 'checking' && !!status.resuming);
  useProgressPolling(writing || pending, resource, 2000);
  return <AutomaticProgress status={status} busy={busy} cancel={cancel} taskId={id} competition={record}
    retrying={!!resource.retryAfter}
    stale={stale} unavailable={!!error} refresh={refresh} syncedAt={writing || pending ? lanesSyncedAt : syncedAt}
    optimization={<ActiveOptimization id={id}/>}/>;
}

// attention 没有提供具体失败阶段。只折叠明确的推荐或优化提示，文件和检查异常仍常显。
const pastWebNotices = new Set([
  '三版推荐未完成。可以直接试用已有方案，未自动重试。',
  '优化未完成，保留三版推荐和已有文件。',
  '排版优化未完成，已保留推荐。',
]);

export function AutomaticNotice({automatic, selected}: {automatic: AutomaticStatus; selected: boolean}) {
  if (!automatic.message || (automatic.pipeline && automatic.stage === 'complete')) return null;
  if (selected && automatic.stage === 'attention' && pastWebNotices.has(automatic.message)) {
    return <details className="task-extra"><summary>查看之前的自动协作提醒</summary><p>{automatic.message}</p></details>;
  }
  return <p className={automatic.stage === 'complete' ? 'automatic-summary' : 'warning'} role="status">{automatic.message}</p>;
}

export function TaskDetail({id, project, onSession, openTask, resource}: {
  resource:ReturnType<typeof useTaskInfo>;
  id:string; project:Project; onSession:(session:Session)=>void; openTask:(id:string)=>void
}) {
  const canOpenFolder = useContext(AgentContext)?.canOpenFolder === true;
  const [selectedWebTask, setSelectedWebTask] = useState<string>();
  const {data, error: readError, refresh, update, syncedAt} = resource;
  // 从项目历史或通知跳转时，先核对所属项目，避免把另一条任务的入口接到当前项目。
  const task = data?.id === id && data.projectId === project.id ? data : null;
  useViewedTask(readError ? null : task);
  const {busy, error, run} = useTaskAction();
  const automatic = task?.automatic;
  const running = inProgress(automatic);
  useProgressPolling(running || task?.status === 'preparing', resource);
  return <>
    {readError && <ReadWarning label="任务信息" resource={resource}/>}
    {!task && !readError && (data ? <p className="warning" role="alert">这条任务和当前项目对不上，请返回任务列表重新选择。</p>
      : <p role="status" className="quiet">正在读取任务…</p>)}
    {task && <>
      <TaskBrief task={task} preparing={!running && task.status !== 'ready'}/>
      {task.error && <p className="warning" role="alert">{task.error}</p>}
      {automatic && automatic.message !== task.error &&
        <AutomaticNotice automatic={automatic} selected={!readError && selectedWebTask === task.id}/>}
      {running && automatic ? <>
        {error && <p className="warning" role="alert">{error}</p>}
        <LiveTask key={id} id={id} status={automatic} busy={busy} stale={!!readError} syncedAt={syncedAt}
          cancel={() => void run(() => api(taskPath(id) + '/automatic/cancel', {}), refresh, refresh)}/>
      </> : task.status === 'ready' ? <>
        <FileLocation.Provider value={{project,task,canOpenFolder}}>
          <TaskCompetition key={automatic?.stage} task={task} taskStale={!!readError} update={update} refresh={refresh} openTask={openTask} onWebSelection={setSelectedWebTask}/>
        </FileLocation.Provider>
        <TaskWorkspaces task={task} onSession={onSession}/>
      </> : <>
        {task.appliedRepair && <RepairStart repair={task.appliedRepair} openTask={openTask} disabled={busy || !!readError}/>}
        <PrepareCopies status={task.status} busy={busy} disabled={!!readError}
          preset={task.automatic || task.appliedRepair ? undefined : readChatMode(task)}
          approve={() => void run(() => api<Task>(taskPath(task.id) + '/approve', {}), update, refresh)}/>
        {error && error !== task.error && <p className="warning" role="alert">{error}</p>}
      </>}
    </>}
  </>;
}
