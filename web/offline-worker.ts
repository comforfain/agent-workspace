import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';
import { QuickJSFFI } from '@jitl/quickjs-wasmfile-release-sync/ffi';
import load from '@jitl/quickjs-wasmfile-release-sync/emscripten-module';
import { componentEngine } from '../server/component-engine';
import type { ComponentAction } from '../shared/preview';
import {validProgress} from './offline-storage';

// 只加载随包带来的固定运行库。候选代码是传入 QuickJS 的数据，不是 Worker 的入口。
self.onmessage = async ({data}: MessageEvent<{wasm: string; source: string; libraries: string; progress?: string}>) => {
  self.onmessage = null;
  try {
    if (data.progress !== undefined && !validProgress(data.progress)) throw Error();
    const binary = Uint8Array.from(atob(data.wasm), c => c.charCodeAt(0));
    const engine = await newQuickJSWASMModuleFromVariant(newVariant({
      type: 'sync', importFFI: async () => QuickJSFFI, importModuleLoader: async () => load,
    }, {wasmModule: () => WebAssembly.compile(binary)}));
    const render = componentEngine(engine, data.source, data.libraries, {progress: data.progress});
    function send(action: ComponentAction | null) {
      const result = render(action);
      const progress = validProgress(result.progress) ? result.progress : null;
      if (action === null && data.progress !== undefined && (!result.html || !progress)) {
        return self.postMessage({error: '无法恢复这份进度。'});
      }
      self.postMessage({...result, progress});
    }
    self.onmessage = ({data}: MessageEvent<ComponentAction>) => send(data);
    send(null);
  } catch {
    self.postMessage({error: '无法启动离线网页。请使用支持 WebAssembly 的最新版浏览器。'});
  }
};
