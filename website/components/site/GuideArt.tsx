export type Illustration = "stack" | "relay" | "agents" | "signal";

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
