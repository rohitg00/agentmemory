import s from "./MemoryFlow.module.css";

const mirror = "translate(720) scale(-1 1)";

function Parts() {
  return (
    <defs>
      <pattern id="pcb-grain" width="5" height="5" patternUnits="userSpaceOnUse">
        <path d="M0 0h2v2H0zM3 3h1.5v1.5H3z" fill="var(--ink)" stroke="none" />
      </pattern>
      <pattern id="pcb-print" width="4" height="4" patternUnits="userSpaceOnUse">
        <path d="M0 0h1v1H0zM2 2h1v1H2z" fill="var(--bg)" stroke="none" />
      </pattern>
      <linearGradient id="pcb-sun" x2="0" y2="1">
        <stop stopColor="#ff6100" /><stop offset="1" stopColor="#ffad54" />
      </linearGradient>
      <g id="pcb-bolt">
        <ellipse cy="2" rx="9" ry="5.2" fill="var(--edge)" />
        <ellipse rx="9" ry="5.2" fill="var(--surface)" />
        <path d="m-4 2 8-4m-8 0 8 4" strokeWidth="1.8" />
      </g>
      <g id="pcb-resistor">
        <path d="m0 0 8-5 19 11v6l-8 5L0 6Z" fill="var(--edge)" />
        <path d="m0 0 8-5 19 11-8 5Z" fill="var(--surface)" />
        <path d="m5 3 8-5 10 6-8 5v6L5 9Z" fill="var(--ink-2)" />
      </g>
      <g id="pcb-pin">
        <path d="M0 0v9l-11 6v4l-6-3v-5l10-6v-9Z" fill="var(--surface)" />
        <path d="m-7-4 7 4v9l-7-4Z" fill="var(--edge)" />
        <path d="m-17 11 6 4" />
      </g>
      <path id="pcb-face" d="M22 175 219 61q8-5 18-5h246q10 0 18 5l197 114q14 8 0 16L501 305q-8 5-18 5H237q-10 0-18-5L22 191q-14-8 0-16Z" />
      <g id="pcb-drive">
        <path d="M-73 0v20q0 4 5 7l61 35q7 4 14 0l61-35q5-3 5-7V0Z" fill="var(--surface)" />
        <path d="M0 40v24q4 0 7-2l61-35q5-3 5-7V0Z" fill="var(--edge)" />
        <path d="M0 40v24q4 0 7-2l61-35q5-3 5-7V0Z" stroke="none" fill="url(#pcb-grain)" opacity=".45" />
        <path d="m-68-5 61-35q7-4 14 0L68-5q10 5 0 10L7 40q-7 4-14 0L-68 5q-10-5 0-10Z" fill="var(--case)" />
        <g transform="matrix(.866 .5 0 1 -64 14)">
          <rect width="43" height="6" rx="3" fill="var(--socket)" />
          <path d="M51 1v4m5-4v4m5-4v4" strokeWidth="2.6" />
        </g>
        <path d="m11 44 45-26m-45 32 45-26" strokeWidth="1.5" />
      </g>
    </defs>
  );
}

function Board() {
  return (
    <>
      <use href="#pcb-face" y="31" fill="url(#pcb-grain)" stroke="none" opacity=".31" />
      <use href="#pcb-face" y="21" fill="var(--socket)" />
      <use href="#pcb-face" y="15" fill="var(--edge)" />
      <use href="#pcb-face" y="8" fill="var(--case)" />
      <use href="#pcb-face" fill="var(--surface)" />
      {[undefined, mirror].map((transform, i) => (
        <g key={i} transform={transform}>
          <use href="#pcb-bolt" x="49" y="183" />
          <use href="#pcb-bolt" x="252" y="69" />
          <use href="#pcb-bolt" x="250" y="293" />
          <g fill="none" stroke="var(--muted)" opacity=".58" strokeWidth="1.25">
            <path d="m143 135 86-50h65l35 20m-190 36 89-51h58l36 21m-179 33 84-48h50l37 21" />
            <path d="m189 147 40-23h19l48 28m-118 4 51-29h14l47 27m-85 28 36 21 37-21" />
            <path d="m270 278 45-26h20l18-11m-78 43 47-27h19l19-11m-77 42 46-26h17l14-8" />
            <g fill="var(--edge)">
              <ellipse cx="270" cy="278" rx="4" ry="2.3" />
              <ellipse cx="275" cy="284" rx="4" ry="2.3" />
              <ellipse cx="283" cy="288" rx="4" ry="2.3" />
            </g>
          </g>
          <use href="#pcb-resistor" x="221" y="108" />
          <use href="#pcb-resistor" x="235" y="100" />
          <use href="#pcb-resistor" x="249" y="92" />
          <g transform="matrix(.866 .5 0 1 114 251)" strokeWidth="1.3">
            <rect width="68" height="10" rx="2" fill="var(--socket)" />
            <path d="M7 3h54" stroke="var(--edge)" strokeDasharray="2 4" strokeWidth="4" />
          </g>
          <path d="M236 315h35m-35 5h20" strokeWidth="1.2" />
        </g>
      ))}
      <g fill="var(--case)" strokeWidth="1.3">
        <rect x="323" y="313" width="74" height="11" rx="3" />
        <path d="M328 318h64" strokeWidth="5" strokeDasharray="1 4" />
      </g>
    </>
  );
}

function Bus({ storage = false }: { storage?: boolean }) {
  const trace = "M161 196 235 239Q243 244 251 239L311 204";
  return (
    <g transform={storage ? mirror : undefined} className={storage ? s.storage : s.input}>
      <g stroke="var(--muted)" opacity=".64" strokeWidth="1.45">
        {[-18, -9, 9, 18].map(y => <path key={y} d={trace} transform={`translate(0 ${y})`} />)}
      </g>
      <path d={trace} stroke="var(--line-2)" strokeWidth="6" />
      <path d={trace} className={s.line} strokeWidth="3.4" />
      <circle cx="243" cy="241.5" r="5" className={s.via} strokeWidth="1.6" />
      <path d={trace} className={s.pulse} pathLength="100" strokeWidth="8" strokeDasharray="9 111" />
    </g>
  );
}

function Terminal() {
  return (
    <g transform="translate(146 178)">
      <path d="M-78 6 17-49 100-1 5 54Z" stroke="none" fill="url(#pcb-grain)" opacity=".65" />
      <path d="M-66 0v-94l86-50 54 31v94L-12 31Z" fill="var(--case)" />
      <path d="M-66 0v-94l54 31v94Z" fill="var(--edge)" />
      <path d="M-66 0v-94l54 31v94Z" fill="url(#pcb-grain)" opacity=".55" />
      <path d="M-60-95l48 27 80-46" fill="none" strokeWidth="1.2" />
      <g transform="matrix(.866 .5 0 1 -59 -81)">
        <path d="M0 0v21M5 0v21M10 0v21M15 0v21M20 0v21M25 0v21M30 0v21M35 0v21" strokeWidth="2.6" />
        <path d="M1 56h21M1 61h21M1 66h21" />
        <circle cx="40" cy="65" r="3" fill="var(--surface)" />
      </g>
      <g transform="matrix(.866 -.5 0 1 -12 -63)">
        <rect width="100" height="94" rx="5" fill="var(--case)" />
        <rect x="7" y="7" width="86" height="66" rx="5" fill="var(--edge)" />
        <rect x="11" y="11" width="78" height="58" rx="6" fill="#20201e" />
        <path d="M16 24q0-8 6-8h15" stroke="#faf9f6" opacity=".38" fill="none" />
        <g className={s.prompt} fill="none">
          <path d="m32 29 11 10-11 10m16 0h18" stroke="var(--accent)" strokeWidth="5" />
          <path d="M31 57h24m6 0h7" stroke="#faf9f6" strokeWidth="3" />
        </g>
        <g className={s.lookup} fill="none" stroke="#ffad54" strokeWidth="5">
          <circle cx="45" cy="35" r="12" /><path d="m54 44 11 12" />
        </g>
        <path className={s.found} d="m31 42 12 11 26-29" fill="none" stroke="var(--accent)" strokeWidth="6" />
        <rect x="10" y="80" width="10" height="6" rx="1" fill="var(--accent)" />
        <rect x="46" y="81" width="42" height="4" rx="2" fill="var(--socket)" />
      </g>
    </g>
  );
}

function Chip() {
  return (
    <g transform="translate(360 169)">
      <path d="M-130 11 0-64 130 11 0 86Z" fill="url(#pcb-grain)" stroke="none" opacity=".74" />
      <path d="M-111 0 0-64 111 0V10L0 74-111 10Z" fill="var(--edge)" />
      <path d="m-111 0 111 64L111 0 0-64Z" fill="var(--surface)" />
      <path d="M-98-24 0-81 98-24V0L0 57-98 0Z" fill="var(--socket)" />
      <path d="M-98-24 0 33 98-24 0-81Z" fill="var(--case)" />
      <path d="M-82-24 0 23 82-24 0-71Z" fill="url(#pcb-grain)" opacity=".5" />
      <path d="M-67-27 0-66 67-27v7L0 19-67-20Z" fill="var(--edge)" />
      <path d="M-67-27 0 12 67-27 0-66Z" fill="url(#pcb-sun)" />
      <path d="M-67-27 0 12 67-27 0-66Z" fill="url(#pcb-print)" stroke="none" />
      <g transform="matrix(.866 -.5 .866 .5 0 -27)" fill="#20201e" stroke="none">
        {[-18, -8, 2, 12].map((y, i) => (
          <rect key={y} y={y} x="-21" width="42" height="6" rx="2" opacity={1 - i * .18} />
        ))}
      </g>
      <circle cx="-81" cy="-24" r="3" fill="var(--ink)" />
      {[1, -1].map(side => (
        <g key={side} transform={`scale(${side} 1)`}>
          {Array.from({ length: 10 }, (_, i) => (
            <use key={i} href="#pcb-pin" x={-81 + 8.5 * i} y={4 + 4.91 * i} />
          ))}
        </g>
      ))}
      <path className={s.lamp} d="m-26 31 26 15 26-15" fill="none" strokeWidth="5" />
    </g>
  );
}

function Storage() {
  return (
    <g transform="translate(563 96)">
      <path d="M-88 96 0 45 88 96 0 147Z" fill="url(#pcb-grain)" opacity=".72" stroke="none" />
      <use href="#pcb-drive" y="54" />
      <use href="#pcb-drive" y="27" />
      <g className={s.cartridge}>
        <use href="#pcb-drive" />
        <ellipse rx="43" ry="24.8" fill="var(--edge)" />
        <ellipse rx="37" ry="21.4" fill="var(--surface)" />
        <ellipse rx="30" ry="17.3" fill="url(#pcb-grain)" />
        <ellipse rx="14" ry="8" fill="var(--case)" />
        <path d="m52 4-35-14-3 3 30 19Z" fill="var(--surface)" />
        <ellipse cx="48" cy="9" rx="6" ry="3.5" fill="var(--edge)" />
        <path className={s.led} d="m-60 20 28 16" strokeWidth="4" />
      </g>
    </g>
  );
}

export function CircuitBoard() {
  return (
    <svg className={s.board} viewBox="0 0 720 376" aria-hidden="true" fill="none"
      stroke="var(--ink)" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
      <Parts />
      <g stroke="var(--line-2)" strokeWidth="1.3">
        <path strokeDasharray="3 6" d="M0 154 260 4m200 0 260 150M0 220l260 150m200 0 260-150M25 183h670" />
        <path d="M49 95h16m-8-8v16m606-16v16m-8-8h16M143 304h16m-8-8v16m418-16v16m-8-8h16" />
      </g>
      <Board />
      <Bus />
      <Bus storage />
      <Terminal />
      <Storage />
      <Chip />
    </svg>
  );
}
