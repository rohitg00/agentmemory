export function Horizon({ className }: { className: string }) {
  return (
    <svg className={className} viewBox="0 0 720 270" fill="none" aria-hidden="true">
      <defs>
        <pattern id="grain" width="4" height="4" patternUnits="userSpaceOnUse">
          <path fill="white" d="M0 0h2v2H0zM2 2h1v1H2z" />
        </pattern>
        <pattern id="lines" width="6" height="4" patternUnits="userSpaceOnUse">
          <path stroke="white" strokeWidth="2" d="M0 1h6" />
        </pattern>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="var(--accent)" />
          <stop offset="1" stopColor="var(--accent-strong)" />
        </linearGradient>
        <mask id="texture"><path fill="url(#grain)" d="M0 0h720v270H0z" /></mask>
        <mask id="ridges"><path fill="url(#lines)" d="M0 0h720v270H0z" /></mask>
        <path id="range" d="M0 85l54 18 25-3 36 11 11-6 31 5 40-24 28-5 18-14 12 1 24-15 49 27 15 1 46 28 46 5 20 11 61-18 64-39 27-3 19-15 28 10 34-30 32 12v238H0Z" />
        <path id="valley" d="M0 42l16 7 37 27 13-3 27 20 20-1 42 29 51-8 46 23 36-8 46 11 61-31 36-3 25-15 56 24 23-8 15 2 32-12 11 4 34-10 58 36 35-13v167H0Z" />
      </defs>
      <g stroke="currentColor">
        <path opacity=".38" strokeDasharray="1 6" d="M0 32H720M0 64H720M0 96H720M100 0V156M353 0V165M596 0V119" />
        <path d="M94 32h12m-6-6v12m247 26h12m-6-6v12m237-38h12m-6-6v12" />
      </g>
      <circle cx="490" cy="86" r="66" fill="url(#sky)" />
      <circle cx="490" cy="86" r="66" fill="var(--bg)" mask="url(#texture)" opacity=".55" />
      <use href="#range" fill="var(--bg)" />
      <use href="#range" fill="currentColor" mask="url(#texture)" />
      <use href="#valley" fill="var(--bg)" />
      <use href="#valley" fill="currentColor" mask="url(#ridges)" />
      <path fill="currentColor" d="M0 140l45-26 88 25 57 25 79-5 96 14 213-38 48-26 18 1 51-50 25-8v218H0Z" />
      <path fill="var(--bg)" mask="url(#texture)" d="M0 97l90 31 190 61 360-64 80-35v180H0Z" />
    </svg>
  );
}
