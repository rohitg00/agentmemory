"use client";

import { useSceneVisibility } from "./useSceneVisibility";
import s from "./FooterLandscape.module.css";

function Turbine({ transform, angle }: { transform: string; angle: number }) {
  return (
    <g transform={transform} fill="currentColor">
      <path d="M-1.6 0h3.2L4 114h-8Z" />
      <path d="M0 3v109h2Z" fill="var(--accent)" />
      <g transform={`rotate(${angle})`}>
        <g className={s.blades}>
          <use href="#coast-blade" />
          <use href="#coast-blade" transform="rotate(120)" />
          <use href="#coast-blade" transform="rotate(240)" />
        </g>
      </g>
      <circle r="4.5" />
      <circle r="2" fill="var(--surface)" />
    </g>
  );
}

export function FooterLandscape() {
  const ref = useSceneVisibility<SVGSVGElement>();

  return (
    <svg ref={ref} className={s.landscape} viewBox="0 0 1440 232" preserveAspectRatio="xMidYMax meet" aria-hidden="true">
      <defs>
        <pattern id="coast-grain" width="5" height="5" patternUnits="userSpaceOnUse">
          <path fill="currentColor" d="M0 0h2v2H0zM3 3h1.5v1.5H3z" />
        </pattern>
        <pattern id="coast-print" width="6" height="6" patternUnits="userSpaceOnUse">
          <path fill="var(--surface)" d="M0 0h2v2H0zM3 3h2v2H3z" />
        </pattern>
        <pattern id="coast-hatch" width="6" height="6" patternUnits="userSpaceOnUse">
          <path stroke="currentColor" d="M-1 1l2-2M0 6l6-6M5 7l2-2" />
        </pattern>
        <linearGradient id="coast-light" x2="0" y2="1">
          <stop stopColor="var(--accent-strong)" />
          <stop offset=".55" stopColor="var(--accent)" />
          <stop offset="1" stopColor="#ffad54" />
        </linearGradient>
        <text id="coast-name" x="720" y="135" textLength="950" lengthAdjust="spacingAndGlyphs"
          textAnchor="middle" fontSize="156" fontWeight="660" letterSpacing="-.055em">agentmemory</text>
        <path id="coast-blade" d="M-1 0l-2-15 3-41 1-1 2 37L1 0Z" />
        <path id="coast-fir" d="M-2 1v-9l-12 2 9-12-6 1 8-13-6 2 6-12-3 1 6-18 6 18-3-1 6 12-6-2 8 13-6-1 9 12-12-2v9Z" />
        <g id="coast-grove">
          <use href="#coast-fir" transform="scale(.65)" />
          <use href="#coast-fir" x="17" />
          <use href="#coast-fir" transform="translate(34) scale(.75)" />
          <use href="#coast-fir" transform="translate(48) scale(.48)" />
        </g>
      </defs>

      <g className={s.wordmark}>
        <use href="#coast-name" fill="url(#coast-light)" />
        <use href="#coast-name" fill="url(#coast-print)" />
      </g>
      <circle cx="130" cy="96" r="54" fill="url(#coast-light)" />
      <circle cx="130" cy="96" r="54" fill="url(#coast-print)" />
      <path fill="var(--surface)" d="M74 83h48v3H74zm65 15h47v2h-47zm-66 11h114v4H73z" />
      <path fill="url(#coast-grain)" d="M0 64h83v5H0zm159 31h55v5h-55zM1177 44h102v5h-102zm90 16h42v5h-42z" />
      <path fill="none" stroke="var(--ink)" strokeWidth="1.8" d="M182 35q8-1 14 6 3-9 13-10m-8 27q5-2 9 3 3-6 10-7" />

      <path fill="url(#coast-grain)" d="M0 91l44 14 29-13 37 36 48-11 25 9 56 35 47-14 107 35 92-15 56 19 63-16 34 8 88-22 62 21 77-15 63 19 48-13 84 15 91-22 28 5 57-42 33 12 46-29 46 10 40-21 59 14v122H0Z" />
      <path fill="url(#coast-hatch)" d="M0 115l39 25 48-21 44 31 68-22 62 43 43 4 73 18 83-10 99 17 87-11 81 8 63-14 45 4 110-14 62 15 51-9 64 6 74-31 59 10 95-47 34 10 56-20v125H0Z" />

      <g color="light-dark(var(--ridge), var(--accent-strong))">
        <Turbine transform="translate(1266 98) scale(.68)" angle={26} />
      </g>
      <path fill="currentColor" d="M0 143l54 3 28 17 74-8 43 7 67 21 71 9 103 12 140 5 98-6 66 5 96-7 130-1 93-9 84-11 85-26 51 9 82-31 75-4v104H0Z" />
      <path fill="url(#coast-print)" d="M0 160l208 19 101 14 356 21 356-12 273-35 146-33v98H0Z" />

      <g fill="var(--ridge)">
        <use href="#coast-grove" transform="translate(24 175) scale(1.18)" />
        <use href="#coast-grove" transform="translate(176 182) scale(.77)" />
        <path d="M0 158l45 4 30 12h64l46 5 89 14 146 22 125 5 243-2 112-6 96 2 190-23 104-12 87-22 63-16v91H0Z" />
      </g>
      <g color="light-dark(var(--forest), var(--accent-ink))">
        <Turbine transform="translate(1360 66)" angle={-17} />
      </g>
      <g fill="var(--forest)">
        <g transform="translate(90 174)">
          <path d="M0 0v-17l18-19h36l18 19V0ZM45-32v-11h7v13Z" />
          <path d="M-5-14l23-25 20 22h38L55-39H18" stroke="var(--surface)" strokeWidth="2" />
          <path d="M11 0v-15h11V0zm31-14h7v8h-7zm12 0h7v8h-7z" fill="var(--accent)" />
        </g>
        <use href="#coast-grove" transform="translate(-4 185) scale(1.45)" />
        <use href="#coast-grove" transform="translate(1442 175) scale(-1.34 1.34)" />
        <use href="#coast-grove" transform="translate(1315 196) scale(.64)" />
        <path d="M0 166l35 14 44-9 93 4 65 24 92 10 87 13 128 10H0Zm1440-19-72 24-60 22-82 12-61 15-275 12h550Z" />
      </g>
    </svg>
  );
}
