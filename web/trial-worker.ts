/// <reference types="vite/client" />
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';
import { QuickJSFFI } from '@jitl/quickjs-wasmfile-release-sync/ffi';
import load from '@jitl/quickjs-wasmfile-release-sync/emscripten-module';
import wasmUrl from '@jitl/quickjs-wasmfile-release-sync/wasm?url';
import {trialEngine, type TrialAction, type TrialSeed} from '../shared/trial-engine';
import type {ProjectTrialJob} from '../shared/project-trial';

type Boot = {script: string; jobSource: boolean | ProjectTrialJob[]; seeds: TrialSeed[]};

// 仅从工作台自身加载固定的 WASM。候选脚本不参与模块解析，也拿不到 Worker 的 API。
self.onmessage = async ({data}: MessageEvent<Boot>) => {
  self.onmessage = null;
  try {
    const response = await fetch(wasmUrl, {mode: 'same-origin'});
    if (!response.ok) throw Error();
    const wasmModule = await WebAssembly.compile(await response.arrayBuffer());
    const engine = await newQuickJSWASMModuleFromVariant(newVariant({
      type: 'sync', importFFI: async () => QuickJSFFI, importModuleLoader: async () => load,
    }, {wasmModule: () => wasmModule}));
    const step = trialEngine(engine, data.script, data.seeds, data.jobSource);
    self.onmessage = ({data}: MessageEvent<TrialAction>) => {
      try { self.postMessage({patches: step(data)}); }
      catch { self.postMessage({error: true}); }
    };
    self.postMessage({patches: step(null)});
  } catch { self.postMessage({error: true}); }
};
