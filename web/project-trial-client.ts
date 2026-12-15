import type {ProjectTrialState, ProjectTrialTarget} from '../shared/project-trial.ts';
import {api} from './api.ts';

export type ProjectTrialView = {
  phase: 'confirm' | ProjectTrialState['status'] | 'unconfirmed';
  run?: ProjectTrialState;
  warning?: string;
};

type Request = (path: string, data?: unknown, signal?: AbortSignal, keepalive?: boolean) => Promise<ProjectTrialState>;

// 每个弹窗只持有一个运行实例。启动回执到达前即使已关窗，也要取得 id 再发停止请求。
export function projectTrialClient(target: ProjectTrialTarget, notify: (view: ProjectTrialView) => void,
  dismiss: () => void, request: Request = api) {
  let run: ProjectTrialState | undefined;
  let phase: ProjectTrialView['phase'] = 'confirm';
  let disposed = false;
  let closing = false;
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = () => phase === 'failed' || phase === 'stopped' || phase === 'confirm';
  function show(next: ProjectTrialView['phase'], warning?: string) {
    phase = next;
    if (!disposed) notify({phase, run, warning});
  }
  function poll() {
    if (!disposed) timer = setTimeout(() => void send('status'), phase === 'ready' ? 2500 : 700);
  }
  async function send(action: 'start' | 'status' | 'demo' | 'stop') {
    clearTimeout(timer);
    const seq = ++sequence;
    const base = '/project-trial/' + encodeURIComponent(run?.id ?? '');
    const path = action === 'start' ? '/tasks/' + encodeURIComponent(target.taskId) + '/project-trial'
      : action === 'status' ? base : base + '/' + action;
    const data = action === 'start' ? {...target, confirmTrial: true} : action === 'status' ? undefined : {};
    try {
      const value = await request(path, data, AbortSignal.timeout(action === 'start' ? 30000 : 12000), action === 'stop');
      if (seq !== sequence) return;
      if (!value.id || (run && value.id !== run.id)) throw Error('收到的结果与这次运行不符。');
      run = value;
      if (value.status === 'failed' || value.status === 'stopped') {
        show(value.status, value.error);
        if (!disposed && closing && value.status === 'stopped') dismiss();
        return;
      }
      if (closing && action === 'start') return send('stop');
      if (closing && value.status !== 'stopping') throw Error('请再试一次。');
      if (value.status === 'ready' && !value.jobs.length) throw Error('还没收到这次生成的任务。');
      show(value.status);
      poll();
    } catch (error) {
      if (seq !== sequence || disposed) return;
      const warning = error instanceof TypeError ? '暂时连不上工作台，请检查它是否还在运行。'
        : error instanceof Error && error.name === 'TimeoutError' ? '工作台没有及时回复。'
        : error instanceof Error ? error.message : '暂时连不上工作台。';
      if (closing) {
        show('unconfirmed', '无法确认项目是否停止。' + warning);
      } else if (!run || Date.now() > run.expiresAt + 60000) {
        show('failed', warning);
      } else {
        show(phase, warning + '工作台会自动再查一次。');
        poll();
      }
    }
  }
  function close() {
    if (ended()) { if (!disposed) dismiss(); return; }
    if (closing && phase !== 'unconfirmed') return;
    closing = true;
    show('stopping');
    // 停止优先于更新、重跑。先前的读取即使迟到，也不能把界面改回运行中。
    if (run) void send('stop');
  }
  return {
    start() {
      if (!disposed && phase === 'confirm') {
        show('starting');
        void send('start');
      }
    },
    demo() {
      if (!disposed && !closing && phase === 'ready' && run && run.jobs.length < 3) {
        show('running');
        void send('demo');
      }
    },
    close,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      close();
    },
  };
}
