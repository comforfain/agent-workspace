import {componentPageSource, type PreviewSource} from '../shared/preview';
import {listenToComponent} from './component-events';
import {staticPage} from './preview-document';
import {progressControls} from './offline-progress';

const status = document.querySelector('p')!;
const frame = document.querySelector('iframe')!;
let runtime: Worker | undefined;
let release: (() => void) | undefined;

function stop(message: string) {
  runtime?.terminate();
  release?.();
  frame.hidden = true;
  status.hidden = false;
  status.textContent = message;
}

async function start() {
  const {worker, css, source, libraries, wasm, scope} = JSON.parse(document.getElementById('page-data')!.textContent!);
  const page: PreviewSource = {
    candidateId: '', executionId: '', slot: '', snapshotHash: '', entry: '', html: '', styles: {}, images: {},
  };
  const controls = progressControls(scope, prepare);
  function documentFor(html: string, revision: number) {
    return staticPage(componentPageSource(page, {revision, html}, css)).srcDoc;
  }

  // 首次打开和导入共用同一条验证路径。在新页面可显示前不终止旧 Worker。
  async function prepare(progress?: string) {
    const url = URL.createObjectURL(new Blob([worker], {type: 'text/javascript'}));
    let runner: Worker;
    try { runner = new Worker(url); } finally { URL.revokeObjectURL(url); }
    try {
      const result = await new Promise<{html: string; progress: string | null}>((resolve, reject) => {
        const guard = window.setTimeout(() => reject(Error('离线运行库启动超时。')), 12000);
        runner.onerror = () => { clearTimeout(guard); reject(Error('离线运行库无法加载。')); };
        runner.onmessage = ({data}) => {
          clearTimeout(guard);
          if (typeof data?.html !== 'string' || (progress !== undefined && !data.progress)) reject(Error(data?.error));
          else resolve(data);
        };
        runner.postMessage({wasm, source, libraries, progress});
      });
      const first = documentFor(result.html, 1);
      return {progress: result.progress, show: () => display(runner, first)};
    } catch (error) {
      runner.terminate();
      throw error;
    }
  }

  function display(runner: Worker, first: string) {
    runtime?.terminate();
    release?.();
    runtime = runner;
    let revision = 1, y = 0, pending = 0, timeout = 0;
    let pressed = false;
    let next: string | undefined;
    function guard() {
      clearTimeout(timeout);
      timeout = window.setTimeout(() => stop('页面响应超时，请刷新后重试。'), 4000);
    }
    // 表单失焦和按钮点击可能连续发生。等待点击完成再替换文档，避免吞掉第二个事件。
    function paint() {
      if (runner !== runtime || pressed || pending || !next) return;
      release?.();
      frame.srcdoc = next;
      next = undefined;
    }
    frame.onload = () => {
      const doc = frame.contentDocument;
      if (!doc || doc.URL === 'about:blank') return;
      status.hidden = true;
      frame.hidden = false;
      controls.pending(false);
      doc.defaultView?.scrollTo(0, y);
      const done = () => { pressed = false; requestAnimationFrame(paint); };
      doc.addEventListener('pointerdown', () => { pressed = true; }, true);
      doc.addEventListener('pointerup', done, true);
      doc.addEventListener('pointercancel', done, true);
      doc.defaultView?.addEventListener('blur', done);
      release = listenToComponent(doc, revision, action => {
        if (pending >= 8) return;
        y = doc.defaultView?.scrollY ?? 0;
        pending++;
        controls.pending(true);
        guard();
        runner.postMessage(action);
      });
    };
    runner.onerror = () => { clearTimeout(timeout); stop('离线运行库无法加载，请刷新后重试。'); };
    runner.onmessage = ({data}) => {
      clearTimeout(timeout);
      if (typeof data?.html !== 'string') return stop(data?.error || '无法显示网页，请刷新后重试。');
      try {
        next = documentFor(data.html, ++revision);
        pending--;
        if (pending) guard();
        else {
          controls.report(data.progress);
          requestAnimationFrame(paint);
        }
      } catch { stop('页面内容异常，请刷新后重试。'); }
    };
    controls.pending(true);
    frame.srcdoc = first;
  }
  await controls.open();
}

void start().catch(() => stop('无法打开离线网页，请使用支持 WebAssembly 的新版浏览器。'));
