export type Illustration = "stack" | "relay" | "agents" | "signal" | "private" | "history" | "contact";

export function GuideArt({ illustration }: { illustration: Illustration }) {
  return (
    <svg width="100%" viewBox="0 0 300 148" aria-hidden="true" fill="none">
      <defs>
        <pattern id="guide-dots" width="4" height="4" patternUnits="userSpaceOnUse">
          <path d="M0 0h2v2H0zM2 2h1v1H2z" fill="var(--ink)" />
        </pattern>
        <g id="sheet" stroke="currentColor" strokeLinejoin="round">
          <path d="M0 0l55 25v7L0 57l-55-25v-7Z" fill="var(--bg)" />
          <path d="M-55 25L0 50l55-25v7L0 57l-55-25Z" fill="currentColor" />
          <path d="M0 0l55 25L0 50l-55-25Z" fill="url(#guide-dots)" />
        </g>
        <g id="stack">
          <use href="#sheet" y="40" />
          <use href="#sheet" y="20" />
          <use href="#sheet" color="var(--accent)" />
          <path d="M0 0l55 25L0 50l-55-25Z" fill="var(--accent)" opacity=".75" />
        </g>
      </defs>
      <g stroke="var(--line-2)" strokeDasharray="2 4">
        <path d="M0 24h300M0 74h300M0 124h300M36 0v148M150 0v148M264 0v148" />
      </g>
      <path stroke="var(--accent)" d="M30 24h12m-6-6v12m222 94h12m-6-6v12" />
      {illustration === "private" && (
        <>
          <use href="#stack" transform="translate(150 43) scale(1.05)" />
          <g stroke="currentColor" strokeWidth="3" fill="var(--bg)">
            <path d="M130 48V31a20 20 0 0 1 40 0v17h-7V31a13 13 0 0 0-26 0v17Z" />
            <rect x="122" y="43" width="56" height="40" rx="5" />
            <path d="M150 63v9" />
          </g>
          <circle cx="150" cy="60" r="5" fill="var(--accent)" />
        </>
      )}
      {illustration === "history" && (
        <>
          <path stroke="var(--accent)" strokeWidth="2" d="M22 125h66V74h91V24h94" />
          <use href="#sheet" transform="translate(58 85) scale(.77)" />
          <use href="#sheet" transform="translate(150 53) scale(.77)" />
          <use href="#stack" transform="translate(242 9) scale(.77)" />
          <path stroke="var(--accent)" strokeWidth="2" d="M222 104l12 12 25-24" />
        </>
      )}
      {illustration === "contact" && (
        <g stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
          <path fill="url(#guide-dots)" d="M83 48h118v76H83z" />
          <rect x="91" y="36" width="118" height="76" rx="3" fill="var(--bg)" />
          <path d="M91 112l59-47 59 47M91 36l59 49 59-49" fill="var(--bg)" />
          <circle cx="150" cy="81" r="9" fill="var(--accent)" stroke="none" />
          <path stroke="var(--accent)" d="M54 49h27M23 65h58m-26 16h26" />
        </g>
      )}
      {illustration === "stack" && <use href="#stack" transform="translate(150 8) scale(1.34)" />}
      {illustration === "relay" && (
        <>
          <path stroke="var(--accent)" d="M70 92l156-39m-13-6 13 6-9 11" />
          <use href="#stack" transform="translate(62 60) scale(.8)" />
          <use href="#stack" transform="translate(236 10) scale(.8)" />
        </>
      )}
      {illustration === "agents" && (
        <>
          <path stroke="currentColor" d="M46 42h18l32 32h108l32-32h18M46 106h18l32-32m108 0 32 32h18" />
          {[42, 106].map(y => (
            <g key={y} fill="var(--accent)">
              <rect x="36" y={y - 5} width="10" height="10" />
              <rect x="254" y={y - 5} width="10" height="10" />
            </g>
          ))}
          <use href="#stack" x="150" y="24" />
        </>
      )}
      {illustration === "signal" && Array.from({ length: 15 }, (_, i) => (
        <path key={i} transform={`translate(0 ${i * 4})`}
          d="M4 62H54C104 62 92 8 132 8S164 80 198 80S220 42 254 42H296"
          stroke={i < 6 ? "var(--accent)" : "currentColor"} strokeDasharray={i > 9 ? "2 2" : undefined} />
      ))}
    </svg>
  );
}
