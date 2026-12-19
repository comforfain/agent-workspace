// 按固定坐标绘制，刷新和窗口缩放时山脊、树林不会跳动。
function Pines({from,count,step,base,slope,height,color}:{
  from:number; count:number; step:number; base:number; slope:number; height:number; color:string;
}) {
  return <g fill={color}>{Array.from({length:count},(_,i) => {
    const x = from + i*step;
    const y = base + slope*i + Math.cos(i*.55)*3;
    const scale = height*(.45 + (i*13%19)/32);
    return <path key={i} transform={`translate(${x} ${y}) scale(${scale})`}
      d="M-.055 0v-.15h-.24l.155-.22h-.11l.15-.22h-.082L0-1l.182.41H.1l.15.22H.14l.155.22h-.24V0Z"/>;
  })}</g>;
}

export function HomeLandscape() {
  return <svg aria-hidden="true" className="home-landscape" viewBox="0 0 660 208" preserveAspectRatio="xMaxYMid slice" fill="none">
    <defs>
      <radialGradient id="dusk" cx="76%" cy="66%" r="66%" gradientTransform="matrix(1 0 0 1.5 0 -.33)">
        <stop stopColor="#f8c9a0"/><stop offset=".22" stopColor="#d6b7b0"/>
        <stop offset=".41" stopColor="#8d98b8"/><stop offset=".68" stopColor="#425c8d"/>
        <stop offset="1" stopColor="#152442"/>
      </radialGradient>
      <linearGradient id="evening-sun" x2="0" y2="1">
        <stop stopColor="#fff2d9"/><stop offset="1" stopColor="#f7bd91"/>
      </linearGradient>
      <linearGradient id="reservoir" x2="0" y2="1">
        <stop stopColor="#c0c9e0"/><stop offset="1" stopColor="#526e9d"/>
      </linearGradient>
    </defs>
    <path fill="url(#dusk)" d="M0 0h660v208H0z"/>
    <circle cx="501" cy="115" r="65" fill="#ffdebd" opacity=".22"/>
    <circle cx="501" cy="115" r="52" fill="url(#evening-sun)"/>
    <g fill="#fff3df">
      {[[199,49],[158,76],[336,29],[426,48],[452,34],[579,59],[604,32],[640,75],[236,66]].map(([x,y]) =>
        <circle key={x} cx={x} cy={y} r="1.3" opacity=".82"/>)}
      <path d="m254 36 1.4 5 5 1.4-5 1.4-1.4 5-1.4-5-5-1.4 5-1.4zM562 25l1.1 4 4 1-4 1-1.1 4-1-4-4-1 4-1z"/>
    </g>
    <path d="M377 104h65l14-3h23m59-18h45l9-3h42M465 117h96" stroke="#fff0dc" strokeWidth="2" strokeLinecap="round" opacity=".65"/>
    <path fill="#959bba" d="m175 151 78-26 84 6 64-20 28 7 24 13 40-9 13 5 35-16 20-4 32-17 18 6 49-12v124H175Z"/>
    <path fill="#697fa9" d="m217 139 74-35 31 6 75 31 41-6 36 9 36-4 50-19 56-13 44-34v134H217Z"/>
    <path fill="#4d6696" d="m96 129 52-25 42 8 45-17 23 4 75 31 25-1 57 10 30 13 68 4 76-26 71-13v91H96Z"/>
    <path fill="url(#reservoir)" d="M298 155h320v53H298z"/>
    <path d="M457 156h78m-65 3h44m-26 4h31m-54 3h42m-17 4h23m-34 4h16m-34 5h30m12-4h22m-69 14h12" stroke="#ffe3bf" strokeWidth="2" strokeLinecap="round"/>
    <path d="m660 113-34 9-38 13-42 4-47 16h161Z" fill="#354e7a"/>
    <Pines from={540} count={26} step={5} base={147} slope={-1.2} height={20} color="#354e7a"/>
    <path d="M0 124c99-7 131-17 233 1s114 34 225 41l-64 8-51 34H0Z" fill="#2c436b"/>
    <Pines from={225} count={31} step={6} base={129} slope={1.4} height={24} color="#2c436b"/>
    <path d="M0 110q154 52 231 40t211 39l-64 6-38 13H0Z" fill="#1a2d50"/>
    <Pines from={150} count={29} step={8} base={155} slope={1.18} height={41} color="#1a2d50"/>
    <path d="M660 130q-58 5-95 35l-56 13 76 10-143 20h218Z" fill="#1a2d50"/>
    <Pines from={553} count={18} step={7} base={178} slope={-2.8} height={45} color="#1a2d50"/>
    <path d="M660 158q-42 19-77 26l-56 24h133Z" fill="#0d1b35"/>
    <Pines from={598} count={8} step={10} base={189} slope={-2.8} height={84} color="#0d1b35"/>
    <path d="M60 95c52-25 161 25 199-13 23-24-19-36-21-13-2 26 54 31 100 9" stroke="#d5e0f6"
      strokeWidth="1.8" strokeLinecap="round" strokeDasharray="4 6"/>
    <g strokeLinejoin="round">
      <path d="m298 68 108-36-72 48Z" fill="#fffdf8"/>
      <path d="m334 80 72-48-58 52-9 19Z" fill="#9eb5de"/>
      <path d="m339 103 21-15-12-4Z" fill="#273d66"/>
      <path d="m348 84 58-52-28 65Z" fill="#e4ecfc"/>
    </g>
  </svg>;
}
