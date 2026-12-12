export function Horizon({ className }: { className: string }) {
  return (
    <svg className={className} viewBox="0 0 560 200" fill="none" aria-hidden="true">
      <defs>
        <pattern id="grain" width="4" height="4" patternUnits="userSpaceOnUse">
          <rect x="1" y="1" width="2.4" height="2.4" shapeRendering="crispEdges" fill="white" />
        </pattern>
        <linearGradient id="haze" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="white" />
          <stop offset=".72" stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="rim">
          <stop stopColor="white" stopOpacity="0" />
          <stop offset=".24" stopColor="white" />
          <stop offset=".82" stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
        <mask id="texture"><rect width="560" height="200" fill="url(#grain)" /></mask>
        <mask id="sides"><rect width="560" height="200" fill="url(#rim)" /></mask>
        <mask id="base"><rect width="560" height="200" fill="url(#haze)" /></mask>
      </defs>
      <g mask="url(#sides)">
        <g mask="url(#base)">
          <g mask="url(#texture)" fill="currentColor">
            <circle cx="366" cy="79" r="49" fill="var(--accent)" />
            <path opacity=".24" d="M0 114Q50 102 98 108L119 94 145 93 191 69 222 82 240 80 294 105 309 96 320 97 352 78 386 96 444 68 490 85 560 50V200H0Z" />
            <path opacity=".5" d="M0 152L60 118 109 105 143 115 190 97 218 97 267 75 298 89 365 110 429 98 487 75 532 92 560 78V200H0Z" />
            <path opacity=".7" d="M0 92L49 99 89 119 134 128 171 116 211 111 270 144 311 118 325 118 365 105 396 87 419 90 450 101 476 99 531 121 560 111V200H0Z" />
            <path d="M0 147L61 140 120 118 146 119 193 136 234 132 295 140 352 125 395 129 448 108 478 113 518 97 560 104V200H0Z" />
          </g>
          <path stroke="currentColor" strokeOpacity=".38" strokeDasharray="1 6" d="M36 42H546M26 72H510M10 102H546M118 30V165M238 16V136M448 18V130" />
          <path stroke="currentColor" d="M114 42h8m-4-4v8m116 26h8m-4-4v8m206-30h8m-4-4v8" />
        </g>
      </g>
    </svg>
  );
}
