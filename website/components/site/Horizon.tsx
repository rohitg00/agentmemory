const peaks = [
  "M0 189l34 13 29-8 36 19 23-3 10 8 43-20 37 24 15-2 21 12 17-6 52 31 30-10 68 30 42-13 118 36H907l86-36 61-2 48-31 27 6 45-29 41 24 74-27 34 13 72-40 45 24V780H0Z",
  "M0 242l19-10 24 6 63-27 30 10 14-5 21 13 49-26 14-11 17 6 57-42 20 20 15 6 23 27 20 7 10 10 124 57 300 54 117-51 57-43 9-1 10-14 15-6 53-45 16 19 32 15 9 13 30 15 36 8 37-15 21 3 28-13 11 4 91-74 16 7 23-15 30 25V780H0Z",
  "M0 160l60 47 40 9 58 46 27 4 26 24 47 8 42 17 40-3 129 46 481 5 84-30 63-5 63-32 32 2 34-16 32-3 47-32 37-16 38-36 60-20V780H0Z",
];

function Pines({ x, y, scale, flip }: { x: number; y: number; scale: number; flip?: boolean }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${flip ? -scale : scale} ${scale})`}>
      <use href="#fir" transform="translate(-55 3) scale(.65)" />
      <use href="#fir" transform="translate(-39 17) scale(.8)" />
      <use href="#fir" transform="translate(-18 -6) scale(.57)" />
      <use href="#fir" />
      <use href="#fir" transform="translate(19 12) scale(.72)" />
      <use href="#fir" transform="translate(35 8) scale(.48)" />
      <use href="#fir" transform="translate(51 19) scale(.66)" />
    </g>
  );
}

function Beacon() {
  return (
    <g transform="translate(132 238)" fill="currentColor">
      <g fill="none" stroke="currentColor">
        <path d="M-24 10l8-71M24 10l-8-71M1 5v-66" strokeWidth="4" />
        <path d="M-24 0l42-33h-36L24 0M-18-33l34-27M18-33l-34-27M-18-59l-19 25h17L-39-5" strokeWidth="2" />
        <path d="M-28-60v-10h56v10m-28-31v-30m-4 15h8M-25-69v10m50-10v10" strokeWidth="1.5" />
      </g>
      <path d="M-29-62h58v5h-58zM-19-62v-21h38v21zm-7-21 21-11H5l21 11v2h-52z" />
      <path d="M-16-79h32v10h-32z" fill="var(--accent)" />
      <path d="M-14-77h6v7h-6zm8 0h6v7h-6zm8 0h5v7H2z" fill="#fff2c6" />
      <circle cy="-121" r="3" fill="var(--accent)" />
      <g fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round">
        <path d="M-9-128q-6 7 0 14M9-128q6 7 0 14" />
        <path opacity=".62" d="M-15-133q-10 12 0 24M15-133q10 12 0 24" />
      </g>
    </g>
  );
}

export function Horizon({ className }: { className: string }) {
  return (
    <svg className={className} viewBox="0 0 1440 780" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <pattern id="grain" width="5" height="5" patternUnits="userSpaceOnUse">
          <path fill="currentColor" d="M0 0h2v2H0zM3 3h1.5v1.5H3z" />
        </pattern>
        <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse">
          <path stroke="currentColor" d="M-1 1l2-2M0 6l6-6M5 7l2-2" />
        </pattern>
        <pattern id="print" width="4" height="4" patternUnits="userSpaceOnUse">
          <path fill="var(--bg)" d="M0 0h1v1H0zM2 2h1v1H2z" />
        </pattern>
        <linearGradient id="daylight" x2="0" y2="1">
          <stop stopColor="#ff6100" /><stop offset="1" stopColor="#ffad54" />
        </linearGradient>
        <linearGradient id="fog" x2="0" y2="1">
          <stop stopColor="var(--bg)" stopOpacity="0" />
          <stop offset="1" stopColor="var(--bg)" />
        </linearGradient>
        <path id="fir" d="M-2 2v-21l-11 4 2-4-8 2 9-10-5 1 9-12-9 5 2-6-5 2 12-15-9 4 7-8-4 1 8-13-8 5 8-13-3 1 5-10 2-15 3 18 5 9-4-1 7 13-7-4 9 13-6-2 9 14-7-3 4 7-8-4 12 17-6-2 8 11-9-4 3 6-10-4V2z" />
        <g id="grove">
          <Pines x={0} y={0} scale={1} />
          <Pines x={92} y={2} scale={0.84} flip />
          <Pines x={185} y={4} scale={0.95} />
        </g>
      </defs>

      <g fill="none" stroke="var(--accent)">
        <path strokeDasharray="1 7" opacity=".6" d="M0 117H368M1090 75h350M1276 0v223M132 20v77M306 67v112M1135 22v185" />
        <path d="M301 117h10m-5-5v10m824-47h10m-5-5v10" />
      </g>
      <circle cx="1256" cy="162" r="101" fill="url(#daylight)" />
      <circle cx="1256" cy="162" r="101" fill="url(#print)" />
      <path fill="var(--bg)" d="M1142 156h104v2h-104zM1290 119h95v2h-95zm-142 61h102v3h-102zm138-4h87v4h-87zm-143 28h244v6h-244z" />
      <path fill="url(#grain)" opacity=".48" d="M0 86h79v4H0zm0 8h46v3H0zm156 52h123v3H156zm116-11h103v2H272zm799 10h157v3h-157zm241-38h128v4h-128zm47-7h81v3h-81z" />
      <path d="M197 88q10-2 16 5 2-8 13-10m-5-12q7-1 10 3 2-5 9-6m3 19q5-1 7 2 2-4 7-5" fill="none" stroke="var(--ink)" strokeWidth="1.6" />
      {peaks.map((d, index) => (
        <g key={index}>
          <path d={d} fill="var(--bg)" />
          <path d={d} fill="currentColor" opacity={.1 + index * .18} />
          <path d={d} fill={index === 1 ? "url(#hatch)" : "url(#grain)"} />
        </g>
      ))}
      <path fill="var(--bg)" opacity=".8" d="M308 156l-35 46 25-17-8 28 19-37 21 13-14-18 27 11-15-6zm773 21-35 45 31-25-10 21 15-15 46 21-31-28zm271-25-58 60 47-38-6 23 24-33 9-5z" />
      <g fill="currentColor">
        <use href="#grove" transform="translate(40 281) scale(.74)" />
        <use href="#grove" transform="translate(235 340) scale(.63)" />
        <use href="#grove" transform="translate(1198 351) rotate(-13) scale(.6)" />
        <use href="#grove" transform="translate(1340 313) rotate(-10) scale(.8)" />
        <path d="M0 255l80 11 48-8 101 65 56-5 54 20 60 40 626 10 112-31 104-29 86-31 113-32V780H0Z" />
      </g>
      <path d="M0 255l80 11 48-8 101 65 56-5 54 20 60 40 626 10 112-31 104-29 86-31 113-32V780H0Z" fill="url(#print)" />
      <g color="var(--ridge)" fill="currentColor">
        <Beacon />
        <Pines x={27} y={257} scale={1.62} />
        <Pines x={184} y={272} scale={0.68} />
        <use href="#grove" transform="translate(229 323) rotate(13) scale(.86)" />
        <use href="#grove" transform="translate(1204 404) rotate(-15) scale(.86)" />
        <Pines x={1398} y={351} scale={1.51} flip />
        <path d="M0 250l53-15 51 4 13-11h32l14 20 16 6 21 30 33 14 21 25 28 5 65 54 41-5 117 88 536-29 102-12 84-46 32 1 89-39 36-6 56-45v491H0Z" />
        <path d="M0 321l87 41 82 11 40 32 154 43 163 95 590-45 97-46 49-1 68-26 110-65v420H0Z" fill="url(#hatch)" color="var(--bg)" opacity=".4" />
      </g>
      <g fill="var(--forest)">
        <Pines x={37} y={542} scale={2.1} />
        <Pines x={155} y={555} scale={1.45} flip />
        <use href="#grove" transform="translate(253 594) scale(1.2)" />
        <use href="#grove" transform="translate(1056 587) scale(1.46)" />
        <Pines x={1345} y={526} scale={1.4} />
        <Pines x={1433} y={490} scale={2.24} flip />
        <path d="M0 493l230 71 482 60 414-28 314-148v332H0Z" />
      </g>
      <path fill="url(#fog)" d="M0 480h1440v300H0z" />
    </svg>
  );
}
