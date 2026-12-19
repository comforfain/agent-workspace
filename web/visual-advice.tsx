import { useEffect, useRef, useState } from 'react';
import type { Competition } from '../server/competition-store';
import type { Advice } from '../shared/advice';
import type { PreviewReviews } from '../shared/preview';
import { visualSizes, type Recommendation, type RecommendationPreview, type VisualPreview, type VisualSize } from '../shared/visual';
import { api } from './api';
import { requestWebReview } from './web-review-request';
import { configuredModel, useDefaultAgent } from './agents';
import { WebAdviceDetails } from './decision';
import { action, observations } from './interaction-results';
import './visual-advice.css';

type Props = {
  competition: Competition; version: string; disabled: boolean; busy: boolean; onBusy: (busy: boolean) => void;
} & (
  | {recommend?: false; previous?: PreviewReviews['visual']; onAdvice: (advice: NonNullable<PreviewReviews['visual']>) => void}
  | {recommend: true; previous?: Recommendation; embedded?: boolean; onAdvice: (advice: Recommendation) => void}
);
type Stage = {kind: 'idle'; message?: string} | {kind: 'preparing' | 'asking' | 'complete'}
  | {kind: 'ready'; preview: VisualPreview | RecommendationPreview};
const expired = '截图已过期，请重新准备并核对。';
const slots = ['A', 'B', 'C'];
// 旧评审只能反映当时的画面，不把它标成当前电脑预览的结论。
const reviewSource = {desktop: '电脑首屏', phone: '历史首屏'};
const text = (value: unknown) => typeof value === 'string' && !!value.trim();

function matchesShots(preview: VisualPreview, version: string, count: number) {
  return preview?.version === version && preview.size === 'desktop' && Number.isFinite(preview.expiresAt)
    && text(preview.goal) && preview.expiresAt > Date.now() && text(preview.token)
    && Array.isArray(preview.images) && preview.images.length === count
    && preview.images.every((image, i) => image?.slot === slots[i] && typeof image.src === 'string' && image.src.length <= 6 * 1024 * 1024
      && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(image.src));
}

export function matchesVisualPreview(preview: VisualPreview, version: string) {
  return matchesShots(preview, version, 2) && !('materials' in preview);
}

export function matchesRecommendationPreview(preview: RecommendationPreview, version: string) {
  return matchesShots(preview, version, 3) && text(preview.model) && text(preview.acceptance)
    && Array.isArray(preview.materials) && preview.materials.length === slots.length
    && preview.materials.every((item, i) => item?.slot === slots[i]
      && Array.isArray(item.files) && item.files.length > 0 && item.files.every(file => text(file?.path) && typeof file.content === 'string')
      && Array.isArray(item.trials) && item.trials.every(trial => trial && Number.isInteger(trial.ordinal) && trial.ordinal > 0
        && action(trial) && ['changed', 'input-only', 'unchanged', 'skipped'].includes(trial.outcome)));
}

function matchesLayouts(layouts: Recommendation['layouts']) {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  return (['A', 'B', 'C'] as const).every(slot => {
    const sample = layouts?.[slot]?.desktop;
    return sample && count(sample.headings) && count(sample.controls) && count(sample.textLength)
      && Array.isArray(sample.issues) && sample.issues.every(issue => issue && count(issue.count) && issue.count > 0
        && ['orphan', 'clipped', 'overflow', 'small', 'contrast'].includes(issue.kind));
  });
}

export function matchesRecommendation(result: Recommendation, version: string) {
  return result?.runId === version && (result.size === 'layout' ? matchesLayouts(result.layouts) : Object.hasOwn(reviewSource, result.size))
    && (result.choice === null || slots.includes(result.choice)) && text(result.reason) && text(result.caution)
    && (result.model === null || text(result.model)) && Array.isArray(result.comparison) && result.comparison.length === slots.length
    && result.comparison.every((item, i) => item?.slot === slots[i] && text(item.visual) && text(item.code));
}

function Materials({preview}: {preview: RecommendationPreview}) {
  return <details className="recommendation-details">
    <summary>核对任务目标、检查标准、三版源码和操作摘要</summary>
    <div className="visual-goal">
      <strong>任务目标</strong><p>{preview.goal}</p>
      <strong>检查标准</strong><p>{preview.acceptance}</p>
    </div>
    {preview.materials.map(({slot, files, trials}) => <section key={slot}>
      <strong>方案 {slot}</strong>
      <p>{trials.length ? trials.map(trial => action(trial) + ' · ' + observations[trial.outcome]).join('，') : '未抽查操作'}</p>
      {files.map(({path, content}) => <details key={path}>
        <summary>{path}</summary>
        <pre><code>{content}</code></pre>
      </details>)}
    </section>)}
  </details>;
}

export function VisualConsent({preview, model, disabled, dismiss, send}: {
  preview: VisualPreview | RecommendationPreview; model: string; disabled: boolean; dismiss: (message?: string) => void; send: () => void;
}) {
  const [loaded, setLoaded] = useState({A: false, B: false, C: false});
  const [large, setLarge] = useState('');
  const {width, height} = visualSizes.desktop;
  const failed = () => dismiss('截图无法完整显示，请重新准备。');
  const ready = preview.images.every(({slot}) => loaded[slot]);
  const recommendation = 'materials' in preview ? preview : undefined;
  return <div className="advice-confirm">
    <p>电脑首屏 · {width} × {height}　点击图片可放大核对。</p>
    <div className={'visual-images' + (recommendation ? ' visual-trio' : '')}>
      {preview.images.map(({slot, src}) => <button type="button" key={slot} aria-pressed={large === slot}
        aria-label={(large === slot ? '缩小' : '放大') + '方案 ' + slot + ' 的截图'}
        onClick={() => setLarge(large === slot ? '' : slot)}>
        <span>方案 {slot}</span>
        <span className="visual-shot"><img src={src} width={width} height={height} alt={'方案 ' + slot + ' 的电脑首屏'}
          onError={failed} onLoad={({currentTarget: image}) => {
            if (image.naturalWidth !== width || image.naturalHeight !== height) return failed();
            setLoaded(previous => ({...previous, [slot]: true}));
          }}/></span>
      </button>)}
    </div>
    {recommendation ? <>
      <Materials preview={recommendation}/>
      <p>请先检查敏感信息。确认后将三张首屏截图、任务目标、检查标准、三版预览源码改动和操作摘要发给
        <strong> {recommendation.model} </strong>，使用一次账号配额。只给建议，不会自动选择或合并。</p>
    </> : <>
      <div className="visual-goal"><strong>本次发送的任务目标</strong><p>{preview.goal}</p></div>
      <p>请检查图片和任务目标中是否有敏感信息。确认后会将这两张截图和任务目标发送给默认模型
        <strong> {model} </strong>，使用一次账号配额。</p>
    </>}
    <div className="task-actions">
      <button type="button" className="primary" disabled={disabled || !ready} onClick={send}>
        {recommendation ? '确认发送并获取推荐' : '确认发送并比较'}
      </button>
      <button type="button" className="secondary" onClick={() => dismiss()}>取消</button>
    </div>
  </div>;
}

export function VisualResult({advice, size}: {advice: Advice; size: VisualSize}) {
  return <div className="advice-result" role="status">
    <h4 className="advice-conclusion">{advice.choice ? '视觉上更推荐方案 ' + advice.choice : '两版各有特点'}
      <span>{reviewSource[size]}截图</span>
    </h4>
    <WebAdviceDetails advice={advice} note="只评价截图中的画面。不会自动选择或合并。"/>
  </div>;
}

export function RecommendationResult({recommendation, reset, disabled, embedded}: {
  recommendation: Recommendation; reset?: () => void; disabled?: boolean; embedded?: boolean;
}) {
  const {size, comparison, choice} = recommendation;
  return <>
    <div className="decision-row">
      <h3 className="advice-conclusion" aria-live="polite">{choice ? 'AI 推荐方案 ' + choice : 'AI 暂时无法选出更好的一版'}
        <span>{size === 'layout' ? '排版统计、代码与操作抽查 · 未发送截图' : reviewSource[size] + '截图、代码与操作抽查'}</span>
      </h3>
      {reset && <button type="button" className="secondary" disabled={disabled} onClick={reset}>
        {size === 'layout' ? '另做截图评审' : '重新比较'}
      </button>}
    </div>
    <WebAdviceDetails advice={recommendation} embedded={embedded}
      note={size === 'layout'
        ? '依据首屏排版统计、代码和本机操作抽查。未发送截图，采纳由你决定。'
        : '依据' + reviewSource[size] + '、代码和本机操作抽查。不会自动选择或合并。'}
      comparison={<div className="recommendation-details">
        {comparison.map(item => <section key={item.slot}>
          <strong>方案 {item.slot}</strong>
          <p><span>{size === 'layout' ? '排版检查' : '首屏'}</span>{item.visual}</p>
          <p><span>代码与交互</span>{item.code}</p>
        </section>)}
      </div>}/>
  </>;
}

function VisualReview(props: Props & {model: string}) {
  const {competition, version, disabled, busy, onBusy, model, previous, recommend} = props;
  const [stage, setStage] = useState<Stage>(previous ? {kind: 'complete'} : {kind: 'idle'});
  const request = useRef<{controller: AbortController; onBusy: Props['onBusy']} | null>(null);
  const locked = busy || disabled;
  useEffect(() => () => {
    if (request.current) {
      request.current.controller.abort();
      request.current.onBusy(false);
      request.current = null;
    }
  }, []);
  useEffect(() => {
    if (stage.kind !== 'ready') return;
    const timer = setTimeout(() => setStage(current => current === stage ? {kind: 'idle', message: expired} : current),
      Math.max(0, stage.preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [stage]);

  async function run() {
    if (locked || request.current || (stage.kind !== 'ready' && stage.kind !== 'idle')) return;
    const preview = stage.kind === 'ready' ? stage.preview : undefined;
    if (preview && preview.expiresAt <= Date.now()) return setStage({kind: 'idle', message: expired});
    const controller = new AbortController();
    request.current = {controller, onBusy};
    onBusy(true);
    // 进入发送阶段就释放页面持有的凭证，失败或停止后必须重新核对图片和材料。
    setStage({kind: preview ? 'asking' : 'preparing'});
    const target = {competitionId: competition.id, expectedVersion: version};
    try {
      if (preview) {
        const confirmed = {...target, token: preview.token, confirmImages: true};
        if (props.recommend) {
          const {recommendation} = await requestWebReview(competition.taskId, 'recommendation',
            {...confirmed, confirmCode: true}, controller.signal);
          if (!matchesRecommendation(recommendation, version) || recommendation.size !== preview.size) {
            throw new Error('综合推荐与当前版本或截图尺寸不符，请重新核对。');
          }
          controller.signal.throwIfAborted();
          props.onAdvice(recommendation);
        } else {
          const {advice} = await requestWebReview(competition.taskId, 'visual', confirmed, controller.signal);
          if (advice.runId !== version || (advice.choice !== null && !['A', 'B'].includes(advice.choice))) {
            throw new Error('视觉建议与当前版本不符，请重新准备截图。');
          }
          controller.signal.throwIfAborted();
          props.onAdvice({...advice, size: preview.size});
        }
        setStage({kind: 'complete'});
      } else {
        const endpoint = '/tasks/' + encodeURIComponent(competition.taskId) + (recommend ? '/preview/recommendation/' : '/preview/visual/');
        const next = await api<VisualPreview | RecommendationPreview>(endpoint + 'prepare', {...target, size: 'desktop'}, controller.signal);
        const valid = recommend ? next && 'materials' in next && matchesRecommendationPreview(next, version)
          : matchesVisualPreview(next, version);
        if (!valid) throw new Error('材料不完整、版本不符或截图已过期，请重新准备。');
        controller.signal.throwIfAborted();
        setStage({kind: 'ready', preview: next});
      }
    } catch (error) {
      if (request.current?.controller === controller) setStage({kind: 'idle', message: controller.signal.aborted
        ? preview ? '已请求停止评审，不会采用本次结果。' : '已停止准备截图。'
        : error instanceof Error ? error.message : '无法完成评审，请重试。'});
    } finally {
      if (request.current?.controller === controller) {
        request.current = null;
        onBusy(false);
      }
    }
  }

  const reset = () => setStage({kind: 'idle'});
  if (props.recommend && props.previous && stage.kind === 'complete') return <RecommendationResult
    recommendation={props.previous} reset={reset} disabled={locked} embedded={props.embedded}/>;
  return <>
    <div className="decision-row">
      <div><h3>{recommend ? '哪一版更适合你？' : '视觉建议'}</h3>
        {stage.kind === 'idle' && <p>{recommend
          ? '让 AI 结合三版电脑首屏、交互和代码给出推荐。先在本机准备，确认后才发送。'
          : '让 AI 看看哪版更清晰、更易读。先在本机截取两版电脑首屏，确认后才发送。'}</p>}
      </div>
      {stage.kind === 'idle' && <button type="button" className="primary" disabled={locked} onClick={() => void run()}>
        {recommend ? '准备综合推荐' : '准备截图'}
      </button>}
      {stage.kind === 'complete' && <button type="button" className="secondary" disabled={locked}
        onClick={reset}>重新比较</button>}
    </div>
    {stage.kind === 'ready' && <VisualConsent key={stage.preview.token} preview={stage.preview} model={model} disabled={locked}
      dismiss={message => setStage(previous && !message ? {kind: 'complete'} : {kind: 'idle', message})} send={() => void run()}/>}
    {(stage.kind === 'preparing' || stage.kind === 'asking') && <div className="task-actions" role="status">
      {stage.kind === 'preparing' ? recommend ? '正在本机准备三版材料…' : '正在本机准备两张截图…'
        : recommend ? 'AI 正在比较三版首屏、交互和代码…' : 'AI 正在比较两版画面…'}
      <button type="button" className="secondary" onClick={() => request.current?.controller.abort()}>
        {stage.kind === 'preparing' ? '停止截图' : recommend ? '停止综合推荐' : '停止视觉评审'}
      </button>
    </div>}
    {stage.kind === 'complete' && !recommend && previous && <VisualResult size={previous.size} advice={previous}/>}
    {stage.kind === 'idle' && stage.message && <p className="warning" role="alert">{stage.message}</p>}
    {stage.kind === 'idle' && previous && <button type="button" className="secondary"
      onClick={() => setStage({kind: 'complete'})}>返回上次结果</button>}
  </>;
}

export function VisualAdvice(props: Props) {
  const agent = useDefaultAgent();
  if (!agent?.installed || !agent.capabilities.imageInput || !agent.capabilities.readOnly || !agent.capabilities.cancellation) {
    if (props.recommend) return props.previous ? <section className="decision-brief visual-advice" aria-label="综合推荐">
      <RecommendationResult recommendation={props.previous} embedded={props.embedded}/>
    </section> : <p className="preview-note">默认助手暂不支持截图评审，你可以直接试用三版网页。</p>;
    if (props.previous) return <VisualResult advice={props.previous} size={props.previous.size}/>;
    return <p className="preview-note">默认助手暂不支持截图评审，你可以在预览中自行比较两版画面。</p>;
  }
  // 版本或收件模型变化时，撤销旧请求和确认状态，不沿用先前的图片。
  const model = agent.name + ' · ' + configuredModel(agent);
  return <section className="decision-brief visual-advice" aria-label={props.recommend ? '综合推荐' : '视觉建议'}>
    <VisualReview key={JSON.stringify([props.competition.taskId, props.competition.id, props.version, agent.id, model])}
      {...props} model={model}/>
  </section>;
}
