// 管理入口在宿主页上，隔离框内的网页不能触发下载、导入或清除。
export const offlineControls = `
<footer hidden>
  <span id="save-state" role="status"></span>
  <button id="manage" type="button" aria-haspopup="dialog">管理进度</button>
</footer>
<dialog aria-labelledby="progress-title">
  <header><h2 id="progress-title">管理进度</h2><button id="close" type="button">关闭</button></header>
  <p>进度只保存在当前浏览器，可能包含输入的文字。请勿填写敏感信息。</p>
  <p>换设备、移动文件或清理浏览器前，请先导出备份。备份只能导入同一版本的网页。</p>
  <div>
    <button id="backup" type="button">导出备份</button>
    <button id="restore" type="button">导入备份</button>
    <button id="reset" type="button">清空进度</button>
    <input id="file" type="file" accept=".json,application/json" hidden>
  </div>
  <small id="feedback" role="status"></small>
</dialog>`

export const offlineStyles = `
*{box-sizing:border-box}
body{display:flex;flex-direction:column;margin:0;height:100vh;height:100dvh;color:#243f35;font:14px/1.6 system-ui,sans-serif}
iframe{border:0;width:100%;flex:1;min-height:0;display:block}
body>p{margin:auto;text-align:center;font-size:15px}
footer,header,dialog div{display:flex;align-items:center;justify-content:space-between;gap:8px}
footer{font-size:12px;padding:4px clamp(10px,3vw,24px);padding-bottom:max(4px,env(safe-area-inset-bottom));background:#f7faf8;border-top:1px solid #dae5df;color:#416052}
button{cursor:pointer;white-space:nowrap;font:inherit;font-weight:600;padding:6px 10px;color:#245943;border-radius:8px;border:1px solid #c7d9ce;background:#fff}
button:enabled:hover{background:#e9f2ec}
button:disabled{opacity:.5;cursor:default}
footer button,header button{border:0;background:transparent}
dialog{width:min(420px,94vw);padding:20px;border:none;color:inherit;border-radius:16px;box-shadow:0 18px 70px #142f2526}
dialog::backdrop{background:#132f2859}
h2{margin:0;font-size:18px}
dialog div{justify-content:flex-start;flex-wrap:wrap;margin-top:20px}
#backup{background:#21553f;color:white;border-color:#21553f}
#reset{color:#9b4129;border:0;margin-left:auto}
small:not(:empty){display:block;margin-top:12px;font-size:13px}
[hidden]{display:none}`
