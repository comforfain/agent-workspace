// 静态页与交互示例共用初始数据和主题，便于对比两版的布局与行为。
const tasks = [
  { title: '确认首页交互细节', group: '设计', time: '14:00', done: false },
  { title: '同步本周发布计划', group: '协作', time: '15:30', done: false },
  { title: '整理用户访谈记录', group: '调研', time: '17:00', done: false },
  { title: '回复评审意见', group: '协作', time: '09:30', done: true },
  { title: '更新组件库图标', group: '设计', time: '10:00', done: true },
  { title: '核对访谈提纲', group: '调研', time: '11:00', done: true },
];
const finished = tasks.filter(task => task.done).length;
const progress = Math.round(finished / tasks.length * 100);

function taskGroup(done: boolean) {
  const items = tasks.filter(task => task.done === done);
  return `<section class="${done ? 'done' : 'pending'}">
    <h2>${done ? '已完成' : '待办'} <small>${items.length}</small></h2>
    <ul>${items.map(task => `<li class="task ${task.group}">
      <i aria-hidden="true"></i><strong>${task.title}</strong>
      <span>${task.group}</span><time>${task.time}</time>
    </li>`).join('')}</ul>
  </section>`;
}

const baseCss = `
    * { box-sizing: border-box }
    body, h1, h2, ul { margin: 0 }
    body { font: 14px/1.45 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; font-variant-numeric: tabular-nums }
    main { max-width: 1024px; padding: 0 5% 20px; margin: auto }
    header, h2, .task, header b { display: flex; align-items: center }
    header { height: 60px; justify-content: space-between; font-size: 13px }
    header b { gap: 9px; font-size: 17px; letter-spacing: .05em }
    header i, li i { display: grid; place-items: center }
    header i { width: 26px; height: 26px; border-radius: 8px }
    header i::before, .done i::before { content: ""; width: 10px; height: 5px; border: solid currentColor; border-width: 0 0 2px 2px; transform: translateY(-1px) rotate(-45deg) }
    h1 { font-size: 25px; letter-spacing: -.03em }
    h2 { margin: 17px 0 8px; gap: 8px; font-size: 15px }
    small { font-size: 13px; font-weight: 500 }
    ul { list-style: none; padding: 0 }
    .task { gap: 10px }
    li strong { font-weight: 600 }
    li span, li time { white-space: nowrap; font-size: 12px }
    li i { flex-shrink: 0; width: 17px; height: 17px; border-radius: 50% }
    .done i::before { width: 7px; height: 3px }
    .done strong { text-decoration: line-through; font-weight: 400 }
    @media (min-width: 720px) {
      header { height: 82px; font-size: 15px }
      header b { font-size: 20px }
      h1 { font-size: 32px }
      h2 { margin: 24px 0 10px; font-size: 17px }
      .task { gap: 14px; font-size: 16px }
      li time, li span, small { font-size: 14px }
    }
  `;

function page(css: string, overview: string) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>日序 · 今日任务</title>
  <style>${baseCss}${css}
  </style>
</head>
<body>
  <main>
    <header><b><i aria-hidden="true"></i>日序</b><span>6 月 18 日 · 星期三</span></header>
    ${overview}
    ${taskGroup(false)}
    ${taskGroup(true)}
  </main>
</body>
</html>`;
}

const listCss = `
  body { background: #f6f9fe; color: #182942 }
  header, small, time, .done strong { color: #5e7089 }
  header b { color: #18305c }
  header i, .week .today, .done i { background: #245fe9; color: white }
  .summary { display: flex; align-items: center; justify-content: space-between; margin: 5px 0 15px }
  .summary span { font-size: 13px; color: #425984 }
  .summary b { color: #245fe9; font-size: 17px }
  .week { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; color: #5d718f }
  .week span { padding: 7px 0; border-radius: 12px; text-align: center; font-size: 12px }
  .week b { display: block; margin-top: 3px; color: #243853; font-size: 16px }
  .week .today { box-shadow: 0 4px 10px #245fe92b }
  .today b { color: inherit }
  ul { background: #fff; border: 1px solid #e2eaf5; border-radius: 15px; padding: 0 14px; box-shadow: 0 3px 10px #24487605 }
  .task { min-height: 49px }
  li + li { border-top: 1px solid #edf1f7 }
  .pending i { border: 1.5px solid #99afcc }
  li span { margin-left: auto; border-radius: 6px; padding: 2px 7px }
  .设计 span { background: #eaf1ff; color: #2359bf }
  .协作 span { background: #fff1dd; color: #96510b }
  .调研 span { background: #e2f6f1; color: #116a56 }
  @media (min-width: 720px) {
    main { max-width: 940px }
    .week span { font-size: 14px }
    .week b { font-size: 19px }
    .summary span { font-size: 15px }
    ul { padding: 0 24px }
    .task { min-height: 56px }
    time { margin-left: 24px }
  }
`;
const list = page(listCss, `
  <div class="summary"><h1>今日任务</h1><span><b>${finished}</b> / ${tasks.length} 项完成</span></div>
  <div class="week">${[...'一二三四五六日'].map((day, i) =>
    `<span${i === 2 ? ' class="today"' : ''}>周${day}<b>${i + 16}</b></span>`).join('')}
  </div>`);

const boardCss = `
  body { color: #f6f5ff; background: #141321 }
  header, small, time, .done strong { color: #bcb9d2 }
  header b { color: white }
  header i { background: #bca8ff; color: #281855 }
  .summary {
    position: relative; overflow: hidden; isolation: isolate; border-radius: 19px;
    display: flex; align-items: center; justify-content: space-between; padding: 18px 22px;
    background: radial-gradient(ellipse at 100% 130%, #9c6aea, transparent 65%), linear-gradient(112deg,#47339b,#6851d5);
  }
  .summary::before, .summary::after {
    content: ""; z-index: -1; position: absolute; inset: -10% -12% -60% 31%;
    transform: rotate(-26deg); border: 1px solid #fff3; border-radius: 50%;
  }
  .summary::after { inset: -35% -16% -20% 40%; transform: rotate(32deg) }
  .summary span { display: block; margin-top: 6px; color: #f0eaff; font-size: 13px }
  .ring {
    display: grid; place-items: center; width: 84px; aspect-ratio: 1;
    background: conic-gradient(#cafa99 ${progress}%, #ffffff38 0); border-radius: 50%;
  }
  .ring b { display: grid; place-items: center; width: 84%; height: 84%; border-radius: inherit; background: #5e49bb; font-size: 21px }
  ul { display: grid; gap: 7px }
  .task { background: #232236; border: 1px solid #34334b; border-radius: 12px; padding: 0 13px; min-height: 46px }
  .设计 { --accent: #c1aaff }
  .协作 { --accent: #ffbd97 }
  .调研 { --accent: #85e1d4 }
  li span { color: var(--accent); margin-left: auto }
  .pending i { border: 1.5px solid var(--accent) }
  .done .task { background: #1c1b2b }
  .done i { color: #171625; background: #aaa5c9 }
  @media (min-width: 720px) {
    .summary { padding: 30px 42px; border-radius: 24px }
    .summary span { font-size: 16px; margin-top: 12px }
    .ring { width: 126px }
    .ring b { font-size: 30px }
    h2 { margin: 28px 0 12px }
    ul { grid-template-columns: repeat(3, 1fr); gap: 16px }
    .task { display: grid; grid-template-columns: 1fr auto; padding: 20px 22px; gap: 8px; min-height: 132px; border-radius: 17px }
    li i { grid-column: 2; grid-row: 1 }
    li span { grid-column: 1; grid-row: 1; margin: 0 }
    li strong, li time { grid-column: 1 / -1 }
    li strong { font-size: 18px }
  }
`;
const board = page(boardCss, `
  <div class="summary">
    <div><h1>今日任务</h1><span>已完成 ${finished} 项 · 还剩 ${tasks.length - finished} 项</span></div>
    <div class="ring"><b>${progress}%</b></div>
  </div>`);

export const previewExamples: {slot: string; html: string; name: string}[] = [
  { slot: 'A', name: '清单视图', html: list },
  { slot: 'B', name: '进度看板', html: board },
];

const controlsCss = `
  button { color: inherit; font: inherit; cursor: pointer; border: 0; background: none; padding: 0; text-align: inherit }
  button:focus-visible { outline: 2px solid var(--action); outline-offset: 2px }
  button.task { width: 100%; text-align: left }
  button.task:hover strong, .reset:hover { color: var(--action) }
  main { padding-bottom: 14px }
  header { height: 52px }
  h2 { margin: 12px 0 7px }
  .controls, .filters { display: flex; align-items: center }
  .controls { justify-content: space-between; margin-top: 14px; font-size: 13px }
  .filters { background: var(--track); padding: 3px; border-radius: 11px }
  .filters button { padding: 0 14px; height: 28px; border-radius: 8px }
  .filters button:hover { color: var(--action) }
  .filters button.active { background: var(--action); color: var(--contrast); font-weight: 600 }
  .reset { color: var(--secondary); padding: 6px 4px; font-weight: 500 }
  .empty { margin: 0; padding: 12px; border: 1px dashed var(--secondary); border-radius: 12px;
    text-align: center; font-size: 13px; color: var(--secondary) }
  @media (min-width: 720px) {
    header { height: 72px }
    h2 { margin: 18px 0 8px }
    .controls { margin-top: 16px; font-size: 14px }
    .filters button { padding: 0 20px; height: 30px }
  }
`;

const interactiveListCss = `
  body { --track: #e7eefa; --action: #245fe9; --contrast: #fff; --secondary: #506482 }
  .summary { margin: 4px 0 10px }
  .summary span { display: flex; align-items: center; gap: 5px }
  .ring { border-radius: 50%; width: 22px; height: 22px; display: grid; place-items: center; margin-right: 3px }
  .ring::after { content: ""; width: 15px; height: 15px; border-radius: 50%; background: #f6f9fe }
  .task:focus-visible { border-radius: 6px }
`;
const interactiveBoardCss = `
  body { --track: #28263d; --action: #c1aaff; --contrast: #271840; --secondary: #bcb9d2 }
  @media (max-width: 719px) {
    .summary { padding: 14px 20px }
    .ring { width: 72px }
    .ring b { font-size: 18px }
  }
`;

const listOverview = `
    <div className="summary">
      <h1>今日任务</h1>
      <span aria-live="polite">
        <i aria-hidden="true" className="ring" style={{background: 'conic-gradient(#245fe9 ' + progress + '%, #dbe5fa 0)'}} />
        <b>{finished}</b> / {tasks.length} 项完成
      </span>
    </div>
    <div className="week">
      {[...'一二三四五六日'].map((day, i) =>
        <span key={day} className={i === 2 ? 'today' : ''}>周{day}<b>{i + 16}</b></span>)}
    </div>`;

const boardOverview = `
    <div className="summary">
      <div><h1>今日任务</h1><span aria-live="polite">已完成 {finished} 项 · 还剩 {tasks.length - finished} 项</span></div>
      <div className="ring" style={{background: 'conic-gradient(#cafa99 ' + progress + '%, #ffffff38 0)'}}>
        <b>{progress}%</b>
      </div>
    </div>`;

// 生成完整的 App.tsx，让每个隔离环境各自维护任务和筛选状态。
function appSource(overview: string) {
  return `import React, { useState } from 'react';

const initialTasks = ${JSON.stringify(tasks, null, 2)};
const groups = [{ label: '待办', done: false }, { label: '已完成', done: true }];

export default function App() {
  const [tasks, setTasks] = useState(initialTasks);
  const [filter, setFilter] = useState('全部');
  const finished = tasks.filter(task => task.done).length;
  const progress = Math.round(finished / tasks.length * 100);

  return <main>
    <header><b><i aria-hidden="true" />日序</b><span>6 月 18 日 · 星期三</span></header>${overview}
    <div className="controls">
      <div className="filters" role="group" aria-label="按任务状态筛选">
        {['全部', '待办', '已完成'].map(label =>
          <button key={label} type="button" className={filter === label ? 'active' : ''}
            aria-pressed={filter === label} onClick={() => setFilter(label)}>{label}</button>)}
      </div>
      <button type="button" className="reset" onClick={() => { setTasks(initialTasks); setFilter('全部'); }}>重置</button>
    </div>
    {groups.filter(group => filter === '全部' || filter === group.label).map(({ label, done }) => {
      const items = tasks.filter(task => task.done === done);
      return <section className={done ? 'done' : 'pending'} key={label}>
        <h2>{label} <small>{items.length}</small></h2>
        {items.length === 0 ? <p className="empty">{done ? '还没有已完成的任务' : '今日任务已全部完成'}</p> :
          <ul>{items.map(task => <li key={task.title}>
            <button type="button" className={'task ' + task.group}
              aria-label={(done ? '标为待办，' : '标为完成，') + task.title}
              onClick={() => setTasks(tasks.map(item => item === task ? { ...item, done: !item.done } : item))}>
              <i aria-hidden="true" /><strong>{task.title}</strong>
              <span>{task.group}</span><time>{task.time}</time>
            </button>
          </li>)}</ul>}
      </section>;
    })}
  </main>;
}`;
}

export const interactiveExamples: {slot: string; name: string; source: string; css: string}[] =
  previewExamples.map(({slot, name}) => ({
    slot, name, source: appSource(slot === 'A' ? listOverview : boardOverview),
    css: baseCss + controlsCss + (slot === 'A' ? listCss + interactiveListCss : boardCss + interactiveBoardCss),
  }));
