const paths = {
  next: 'm9 5 7 7-7 7',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3.5 2',
  attention: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7.5v5m0 3.5v.25',
  tasks: 'M10 6h11m-11 6h11m-11 6h11M2 5l1.5 1.5L6.5 3M2 11l1.5 1.5 3-3.5M3.5 18h.3',
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z',
  power: 'M12 3v9M7 5.6a8.5 8.5 0 1 0 10 0',
  bell: 'M18.5 10a6.5 6.5 0 0 0-13 0c0 4-1.2 5.3-2.3 6.7A.8.8 0 0 0 4 18h16a.8.8 0 0 0 .8-1.3c-1.1-1.4-2.3-2.7-2.3-6.7ZM10 20.5a2.5 2.5 0 0 0 4 0M12 2v1.5',
  panel: 'M3 5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5zM15 4v16',
  sidebar: 'M3 5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5zM9 4v16',
  folder: 'M2.5 6a2 2 0 0 1 2-2H9l2.5 2.8h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2ZM3 10h18',
  chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5.5 3v-3H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM7.5 9.5h9m-9 4H13',
  discussion: 'M4 3h11a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM20 8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2v3l-5-3h-5m-4-11h7',
  terminal: 'm5 6 6 6-6 6m7 0h7',
  plus: 'M12 5v14M5 12h14',
  pick: 'M4 9V5a1 1 0 0 1 1-1h4m6 0h4a1 1 0 0 1 1 1v4M4 15v4a1 1 0 0 0 1 1h4m1-10 11 4-5 2-2 5z',
  new: 'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M16.7 4.3l3 3m1.2-1.2a2 2 0 0 0-3-3L9 12l-1 4 4-1Z',
  search: 'M18 10.7a7.3 7.3 0 1 1-14.6 0 7.3 7.3 0 1 1 14.6 0ZM16 16l5 5',
  team: 'M3 4h8v10H3zM14 10h7v10h-7zM15 4h3v3M9 20H6v-3',
  arrow: 'M6 18 18 6M7 6h11v11',
  send: 'M12 20V4m-7 7 7-7 7 7',
  down: 'm6 9 6 6 6-6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3m-4 4v3',
  layers: 'm2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5',
  doc: 'M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h4',
  tree: 'M4 3h6v5H4zM14 10h6v4h-6zm0 7h6v4h-6zM7 8v9a2 2 0 0 0 2 2h5M7 12h7',
  close: 'M6 6 18 18M6 18 18 6',
  check: 'm4 12 5 5 11-11',
};
export function Glyph({name}: {name: keyof typeof paths}) {
  return <svg className={'glyph glyph-' + name} viewBox="0 0 24 24" width="18" height="18"
    fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true"><path d={paths[name]}/></svg>;
}

export function BrandMark() {
  return <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="10" fill="#152442"/>
    <path d="m4.5 15.5 22-9-7.7 19-4.7-7.1Z" fill="#fffdf8"/>
    <path d="m14.1 18.4 12.4-12-15.2 10.6.5 6.3Z" fill="#9eb5de"/>
    <path d="m11.8 23.3 2.3-4.9 1.8 2.6Z" fill="#f8c9a0"/>
  </svg>;
}

// 首屏插画与任务封面共用纸飞机、日落和山形，不依赖网络图片。
export function ProjectArtwork() {
  return <svg className="project-art" viewBox="0 0 376 148" fill="none" aria-hidden="true">
    <circle cx="258" cy="87" r="52" fill="#ffead6"/>
    <circle cx="258" cy="87" r="43" fill="#f8c9a0"/>
    <path d="M128 80h35c6-13 27-15 32 0h13m90-15h35m-11-5h-12" stroke="#d3dae8" strokeWidth="2" strokeLinecap="round"/>
    <path d="m67 138 62-31 21 1 66-31 35 24 16-5 27 7 35-24 47 23v46H67" fill="#bccbe3"/>
    <path d="M56 147q52-45 100-34t88 4q53-42 132-12v43" fill="#8da3c8"/>
    <path d="M112 148q45-33 79-33c51 0 74 20 131 9l54-12v36" fill="#526e9d"/>
    <path d="M208 148q115-12 94-49c14 9 67 11 74 26v23" fill="#2c436b"/>
    <path d="m314 138 10-34 11 34m-24-2-7-25-9 25m51-6 7-22 7 22" fill="#152442"/>
    <path d="M12 98c39 30 110-1 87-29-21-26-51 28 13 16 21-4 49-19 63-31" stroke="#667ea9" strokeWidth="1.7" strokeDasharray="4 6" strokeLinecap="round"/>
    <g stroke="#273d66" strokeWidth="2" strokeLinejoin="round">
      <path d="m150 43 99-30-54 47Z" fill="white"/>
      <path d="m184 54 65-41-55 42-8 21Z" fill="#adc0e0"/>
      <path d="m186 76 19-14-11-7Z" fill="#425c8d"/>
      <path d="m194 55 55-42-28 59Z" fill="#e4ecfc"/>
    </g>
    <path d="M119 25h14m-7-7v14m159-17v10m-5-5h10" stroke="#cb8f5e" strokeWidth="2.2" strokeLinecap="round"/>
    <path d="M315 38q6-2 10 3 3-8 12-9M72 43q6-1 9 3 2-6 10-7" stroke="#425c8d" strokeWidth="1.8" strokeLinecap="round"/>
  </svg>;
}

export function TaskCover({index}: {index: number}) {
  return <svg className="task-cover" viewBox="0 0 260 88" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    {index === 0 ? <>
      <path fill="#e2eaf6" d="M0 0h260v88H0z"/>
      <circle cx="188" cy="37" r="23" fill="#f8c9a0"/>
      <path fill="#adbfdf" d="M0 76 55 36l23 6 20-11 42 24 31-5 51 21 38-24v41H0Z"/>
      <path fill="#738db8" d="M0 40Q60 60 97 65t80-8q48-19 83-2v33H0Z"/>
      <path fill="#354e7a" d="M0 54q30 22 100 19t80 15H0Zm260-1q-60 6-104 35h104Z"/>
      <path d="M117 24q6-1 10 4 4-7 11-7m-30 12 5 3 6-5" fill="none" stroke="#354e7a" strokeWidth="1.6"/>
    </> : index === 1 ? <>
      <path fill="#faebdf" d="M0 0h260v88H0z"/>
      <circle cx="66" cy="37" r="23" fill="#edb88c"/>
      <path d="M-5 41q68 0 146 47H0Z" fill="#bc9da2"/>
      <path d="M48 88C122 88 149 19 260 20v68Z" fill="#dfb9a6"/>
      <path d="M69 88c72-4 107-49 191-42v42Z" fill="#8889a3"/>
      <path d="M119 88q64-5 141-37v37Z" fill="#495775"/>
      <path d="M16 23h34m-25-5h17m65 14h35" stroke="#fff7e7" strokeWidth="3" strokeLinecap="round"/>
    </> : <>
      <path fill="#c0c9e0" d="M0 0h260v88H0z"/>
      <circle cx="161" cy="37" r="19" fill="#fff2d9"/>
      <path fill="#909bbd" d="M0 88V38l48-16 53 43 37-22 27 12 30-18 18 5 23-15 24 9v52Z"/>
      <path fill="#5d6d99" d="M0 88V51l52-13 81 36 53-12 54-22 20 1v47Z"/>
      <path fill="#293b61" d="M0 88V54l86 25 70-15 42 6 62-21v39Z"/>
      <path d="M60 17v12m-6-6h12m142-5v8m-4-4h8" stroke="white" strokeWidth="2" strokeLinecap="round"/>
    </>}
  </svg>;
}
