export function Summit() {
  return (
    <svg viewBox="0 0 540 310" fill="none" aria-hidden="true">
      <defs>
        <pattern id="scree" width="4" height="4" patternUnits="userSpaceOnUse">
          <path d="M0 0h1.5v1.5H0zM2 2h1v1H2z" fill="var(--accent)" />
        </pattern>
        <pattern id="cliff" width="5" height="5" patternUnits="userSpaceOnUse">
          <path stroke="var(--accent-strong)" d="M-1 2l3-3M0 5l5-5M3 6l3-3" />
        </pattern>
        <pattern id="sunlight" width="4" height="4" patternUnits="userSpaceOnUse">
          <path fill="var(--bg)" d="M0 0h1v1H0zM2 2h1v1H2z" />
        </pattern>
        <path id="summit" d="M0 310l44-25 31-27 35-9 40-30 21-9 28-34 10-4 21-30 27-14 18-26 16-8 19-24 22 22 9 20 17 16 26 43 30 21 18 23 31 21 21 27 27 15 29 32Z" />
      </defs>
      <g stroke="var(--accent)" strokeDasharray="1 7" opacity=".7">
        <path d="M30 102h488M0 182h540M26 262h493M87 58v252M191 4v306M310 24v286M449 38v272" />
      </g>
      <path stroke="var(--accent)" d="M81 102h12m-6-6v12m98-6h12m-6-6v12m252 74h12m-6-6v12" />
      <circle cx="384" cy="141" r="92" fill="var(--accent)" />
      <circle cx="384" cy="141" r="92" fill="url(#sunlight)" />
      <path fill="var(--bg)" d="M399 125h90v2h-90zm-70 25h100v3H329zm81 10h81v4h-81z" />
      <path fill="url(#scree)" d="M17 302l28-42 25-10 48-57 11 6 26-26 19 21 20-9 8-13 23 5 94 43 54-56 41 30 14-4 16 8 27-16 30 46 21 13 18 69H0Z" />
      <use href="#summit" fill="var(--bg)" />
      <use href="#summit" fill="url(#scree)" />
      <path d="M310 70l22 22 9 20 17 16 26 43 30 21 18 23 31 21 21 27 27 15 29 32H199l82-49-47 8 54-54-28 9 32-48-26 22 46-84-19 17z" fill="url(#cliff)" />
      <path d="M310 70l11 32 15 9 15 49 28 50-12-46 38 49 40 34 17 28 44 35h-76l-27-37-47-31-12-44-7 25-29-25 31 65-47 47H130l72-40 56-18 37-52-33 25 13-33-53 46-25 3-88 69H0l75-52 35-9 40-30 21-9 28-34 10-4 21-30 27-14 18-26 16-8z" fill="var(--accent)" />
      <path d="M310 70l-22 41-26 26-34 49-42 16 29-29-52 44-36 14 23-12 21-9 28-34 10-4 21-30 27-14 18-26 16-8zM322 112l8 55 20 44-5-42zM248 295l36-25 31-43-17 43-26 25Z" fill="var(--bg)" />
      <path d="M16 310l116-35 43-28 75-26-31 36-67 53zm264 0 56-57 66 57zm141-66 119 66h-42z" fill="url(#cliff)" />
      <path d="M310 73V17" stroke="var(--ink)" strokeWidth="2.4" />
      <path d="M311 18c15-11 26 8 44-1v24c-17 10-29-9-44 2z" fill="var(--accent)" />
      <g stroke="var(--ink)">
        <path d="M78 308Q91 296 106 291T201 254Q218 239 184 230T242 193Q298 168 268 160T276 123L310 71" strokeWidth="2" strokeDasharray="3 5" />
        {[ [106, 291], [201, 254], [184, 230], [242, 193], [268, 160], [310, 71] ].map(([x, y]) =>
          <circle key={y} cx={x} cy={y} r="4.5" fill="var(--bg)" strokeWidth="2" />)}
        <path d="M90 143q9-4 18 4 1-9 13-12m6-12q6-3 10 2 1-6 9-8m-7 33q6-1 9 3 3-7 10-6" strokeWidth="1.6" />
      </g>
    </svg>
  );
}
