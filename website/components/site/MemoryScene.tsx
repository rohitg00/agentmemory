"use client";

import { useId } from "react";
import { AGENT_GLYPHS } from "./hero-agents";
import { useSceneVisibility } from "./useSceneVisibility";
import s from "./MemoryScene.module.css";

const keyRows: number[][] = [
  Array(12).fill(10),
  [15, ...Array(9).fill(10), 15],
  [18, ...Array(8).fill(10), 22],
  [12, 12, 13, 49, 12, 12, 10],
];

function Computer({ id }: { id: string }) {
  return (
    <g id={id + "-rig"}>
      <path d="M22 224l106-61 144 83-105 61q-6 4-13 0L22 231q-7-3 0-7Z" fill={`url(#${id}-grain)`} opacity=".34" stroke="none" />
      <g transform="matrix(.8660254 -.5 .8660254 .5 36 224)">
        <rect x="6" y="8" width="127" height="85" rx="6" fill="var(--ink-2)" stroke="none" opacity=".22" />
      </g>
      <path d="m49 217 67 39v12l-67-39Z" fill="var(--socket)" />
      <path d="m116 256 106-61v12l-106 61Z" fill="var(--lip)" />
      <path d="M40 217V100q0-5 5-8l102-59q6-3.5 12 0l64 37q6 3 6 10v111l-115 70q-4 0-8-2l-61-35q-5-3-5-7Z" fill="var(--case)" />
      <path d="M42 96l74 43v122q-6 0-10-2l-61-35q-5-3-5-7V100q0-3 2-4Z" fill="var(--side)" stroke="none" />
      <path d="M42 96l74 43v122q-6 0-10-2l-61-35q-5-3-5-7V100q0-3 2-4Z" fill={`url(#${id}-grain)`} opacity=".79" stroke="none" />
      <path d="M42 96l74 43M51 91l65 37q5 3 11 0l94-54" strokeWidth="1.25" opacity=".55" />
      <g transform="matrix(.8660254 .5 0 1 40 100)">
        <path d="M72 -4v122" strokeWidth="1.4" />
        <path d="M11 16v27m5-27v27m5-27v27m5-27v27m5-27v27m5-27v27m5-27v27m5-27v27m5-27v27m5-27v27" stroke="var(--socket)" strokeWidth="2.45" />
        <path d="M11 99h21m-21 5h21m-21 5h21" strokeWidth="1.55" />
        <circle cx="58" cy="103" r="3.8" fill="var(--lip)" strokeWidth="1.3" />
        <path d="m56 105 4-4" strokeWidth="1" />
      </g>
      <g transform="matrix(.8660254 -.5 0 1 114 266)">
        <rect y="-133" width="132" height="129" rx="7" fill="var(--front)" />
        <rect x="9" y="-123" width="114" height="88" rx="8" fill="var(--lip)" strokeWidth="1.6" />
        <path d="M14-112Q14-118 21-118H111Q118-118 118-112V-47L109-50H20L14-45Z" stroke="none" fill="var(--socket)" />
        <rect x="16" y="-116" width="100" height="76" rx="9" fill="#20201e" stroke="#11120f" strokeWidth="1.65" />
        <rect x="16" y="-116" width="100" height="76" rx="9" fill={`url(#${id}-scan)`} stroke="none" />
        <path d="M22-100v-5q0-6 6-6h23" stroke="var(--glass)" opacity=".35" strokeWidth="1.6" />
        <rect x="64" y="-23" width="55" height="5" rx="2.5" fill="var(--socket)" strokeWidth="1.45" />
        <rect x="14" y="-24" width="10" height="8" rx="1.5" fill="var(--accent)" strokeWidth="1.5" />
        <path d="M34-21h15m-15 4h9" strokeWidth="1.3" />
      </g>
      <path d="M123 275l112-65 35 20v7l-112 65-35-20Z" fill="var(--side)" />
      <path d="M158 295v7l112-65v-7Z" fill="var(--front)" />
      <g transform="matrix(.8660254 -.5 .8660254 .5 123 275)">
        <rect width="130" height="40" rx="2.8" fill="var(--case)" />
        <g strokeWidth="1.35" fill="var(--front)">
          {keyRows.map((keys, row) => (
            <g key={row} transform={`translate(5 ${4.5 + row * 8.5})`}>
              {keys.map((width, col) => (
                <rect key={col} x={keys.slice(0, col).reduce((a, b) => a + b, 0)}
                  width={width - 1.8} height="6.25" rx="1.2"
                  fill={(row === 0 && col === 0) || (row === 2 && col === keys.length - 1) ? "var(--accent)" : undefined} />
              ))}
            </g>
          ))}
        </g>
      </g>
    </g>
  );
}

function Parts({ id, computer }: { id: string; computer: boolean }) {
  return (
    <defs>
      <pattern stroke="none" id={id + "-grain"} width="5" height="5" patternUnits="userSpaceOnUse">
        <path fill="var(--ink-2)" d="M0 0h2v2H0zM3 3h1.5v1.5H3z" />
      </pattern>
      <pattern stroke="none" id={id + "-print"} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="scale(1.8)">
        <path fill="var(--bg)" d="M0 0h1v1H0zM2 2h1v1H2z" />
      </pattern>
      <linearGradient id={id + "-sun"} x2="0" y2="1">
        <stop stopColor="#ff6100" /><stop offset="1" stopColor="#ffad54" />
      </linearGradient>
      <pattern stroke="none" id={id + "-scan"} width="2" height="4" patternUnits="userSpaceOnUse">
        <rect width="2" height="1.3" fill="var(--glass)" opacity=".105" />
      </pattern>
      {computer && <Computer id={id} />}
      <path id={id + "-face"} d="M-104 -4 -8 -59.4Q0 -64 8 -59.4L104 -4Q111 0 104 4L8 59.4Q0 64 -8 59.4L-104 4Q-111 0 -104 -4Z" />
      <clipPath id={id + "-top"}><use href={`#${id}-face`} /></clipPath>
      <g id={id + "-disk"}>
        <path d="M-107.5 0v19q0 2 3.5 4L-8 78.4Q0 83 8 78.4L104 23q3.5-2 3.5-4V0Z" fill="var(--front)" />
        <path d="M0 62v18.6q4 0 8-2.2L104 23q3.5-2 3.5-4V0Z" fill="var(--side)" strokeWidth="1.3" />
        <path d="M0 62v18.6q4 0 8-2.2L104 23q3.5-2 3.5-4V0Z" fill={`url(#${id}-grain)`} stroke="none" opacity=".68" />
        <use href={`#${id}-face`} fill="var(--case)" />
        <g transform="matrix(.866025 .5 0 1 -96 9)">
          <rect y="6" width="30" height="4" rx="2" fill="var(--socket)" strokeWidth="1.25" />
          <path d="M43 7v3m6-3v3m6-3v3" strokeWidth="2" />
        </g>
      </g>
    </defs>
  );
}

function Stack({ id, record, transform }: { id: string; record?: string; transform: string }) {
  return (
    <g transform={transform}>
      <use href={`#${id}-face`} y="143" fill={`url(#${id}-grain)`} stroke="none" opacity=".48" />
      <use href={`#${id}-face`} y="131" fill="var(--socket)" stroke="none" />
      <g className={s.bottom}><use href={`#${id}-disk`} y="105" /></g>
      <g className={s.middle}><use href={`#${id}-disk`} y="70" /></g>
      <g className={s.upper}><use href={`#${id}-disk`} y="35" /></g>
      <g className={s.lid}>
        <use href={`#${id}-disk`} />
        <g clipPath={`url(#${id}-top)`} stroke="none">
          <use href={`#${id}-face`} fill={`url(#${id}-grain)`} opacity=".33" />
          <g className={s.stored}>
            <use href={`#${id}-face`} fill={`url(#${id}-sun)`} />
            <use href={`#${id}-face`} fill={`url(#${id}-print)`} />
            <g className={s.shine} opacity="0"><path d="M-12-64h60L-12 64h-60Z" fill={`url(#${id}-print)`} /></g>
          </g>
        </g>
        <use href={`#${id}-face`} fill="none" />
        <g className={s.stored}>
          <path d="m-95 17 22 12.7" stroke="var(--accent)" strokeWidth="4" />
          <g transform="matrix(.8660254 -.5 .8660254 .5 0 0)" stroke="none">
            <rect x="-40" y="-25" width="80" height="50" rx="7" fill="#532d22" />
            <text y="11" fill="#ffad54" textAnchor="middle" fontSize="33" fontWeight="700">{record ?? "≡"}</text>
          </g>
        </g>
      </g>
    </g>
  );
}

type Setup = "local" | "cloud" | "team";
type Transfer = Setup | "Capture" | "Recall";

function ScreenIcon({ scene, right }: { scene: Transfer; right: boolean }) {
  if (scene === "local") {
    const icon = AGENT_GLYPHS.find(agent => agent.name === (right ? "Codex" : "Claude Code"));
    return <path d={icon?.d} fillRule="evenodd" transform="translate(-19 -29) scale(1.6)" />;
  }
  if (scene === "team") {
    return right ? (
      <g fill="none" stroke="currentColor" strokeWidth="3">
        <circle cx="-9" cy="-19" r="8" />
        <path d="M-25 4a16 13 0 0 1 32 0ZM5-26a8 8 0 1 1 0 14M10-8a15 12 0 0 1 13 12H14" />
      </g>
    ) : (
      <g fill="none" stroke="currentColor" strokeWidth="3">
        <circle cy="-20" r="9" /><path d="M-17 5a17 13 0 0 1 34 0Z" />
      </g>
    );
  }
  if (scene === "cloud" && right) {
    return <path d="M-13 3a11 11 0 0 1-1-22 14 14 0 0 1 27 4A9 9 0 0 1 12 3Z" fill="none" stroke="currentColor" strokeWidth="3" />;
  }
  return <path d="m-20-23 13 12-13 12m21 0h17" stroke="currentColor" strokeWidth="4" fill="none" />;
}

type TransferProps = { id: string; scene: Transfer; record?: string };

function Station({ id, scene, record, right = false }: TransferProps & { right?: boolean }) {
  const mirror = right ? "translate(960) scale(-1 1)" : undefined;
  const face = right ? "matrix(.8660254 .5 0 1 788.84 155)" : "matrix(.8660254 -.5 0 1 171.16 155)";
  const track = "M224 201 273 172.7Q279 169.3 285 172.7L328 197.5Q334 201 340 197.5L400 162.9";

  return (
    <>
      <g transform={mirror} stroke="var(--faint)">
        <path d={track} transform="translate(0 -8)" opacity=".55" strokeWidth="1.4" />
        <path d={track} transform="translate(0 8)" opacity=".55" strokeWidth="1.4" />
        <path d={track} strokeWidth="2.6" />
        <circle cx="279" cy="171" r="5" fill="var(--surface)" />
        <circle cx="334" cy="199" r="5" fill="var(--surface)" />
        <g className={right ? s.read : s.write} stroke="var(--accent)" strokeWidth="2.8">
          <path d={track} />
          <path d={right ? "m311 183-12-1 7 10" : "m303 177 7 10-12-1"} fill="var(--accent)" />
        </g>
        <use href={`#${id}-rig`} stroke="var(--ink)" />
      </g>
      <g transform={face} stroke="none" color={right ? "var(--glass)" : "var(--accent)"} fill="currentColor">
        <ScreenIcon scene={scene} right={right} />
        <g className={right ? s.result : undefined} fill={right ? "var(--accent)" : "var(--glass)"}>
          {record ? <text y="27" textAnchor="middle" fontSize="22" fontWeight="650">{record}</text> :
            <path d="M-28 14H9v4h-37zM14 14h11v4H14zM-28 24h20v4h-20zM-3 24h15v4H-3z" />}
        </g>
        {right && (
          <g className={s.ask} opacity="0" stroke="var(--accent)" strokeWidth="3" fill="none">
            <circle cx="-2" cy="20" r="6" /><path d="m3 25 5 5" />
          </g>
        )}
      </g>
    </>
  );
}

function Packet({ record }: { record?: string }) {
  if (!record) {
    return (
      <path fill="var(--accent)" stroke="none"
        d="M-30-5h6v6h-6zM-19 6h5v5h-5zm4-18h8v8h-8zM-2-4h11v11H-2zM13 5h7v7h-7zM15-13h10v10H15zM29 1h4v4h-4z" />
    );
  }
  return (
    <g transform="scale(1.28)" stroke="#532d22">
      <path d="M-25-12v24l5 4h45v-25l-5-5Z" fill="var(--accent-strong)" />
      <rect x="-25" y="-15" width="46" height="27" rx="4" fill="var(--accent)" />
      <text x="-2" y="4.8" textAnchor="middle" fill="#20201e" stroke="none" fontSize="17" fontWeight="700">{record}</text>
    </g>
  );
}

function Handoff(props: TransferProps) {
  const { id, scene, record } = props;
  const write = scene !== "Recall";
  const read = scene !== "Capture";
  return (
    <>
      {record && (
        <g opacity=".8" stroke="var(--line-2)" strokeWidth="1.15">
          <path d="M52 252 448 23m64 0 396 229M58 157l257 149M902 157 645 306M335 310l344-199m-54 199L281 111" strokeDasharray="3 6" />
          <path d="M313 101h12m-6-6v12m316-6h12m-6-6v12M301 271h12m-6-6v12m340-6h12m-6-6v12" />
        </g>
      )}
      {write && <Station {...props} />}
      {read && <Station {...props} right />}
      <Stack id={id} record={record} transform="translate(480 94)" />
      {write && <g className={s.save} opacity="0"><Packet record={record} /></g>}
      {read && (
        <>
          <g className={s.query} opacity="0" stroke="var(--accent-ink)" strokeWidth="3" fill="var(--surface)">
            <circle r="10" /><path d="m7 7 8 8" />
          </g>
          <g className={s.copy} opacity="0"><Packet record={record} /></g>
        </>
      )}
    </>
  );
}

function Drive({ id }: { id: string }) {
  return (
    <g transform="translate(0 -10) scale(1.28)">
      <use href={`#${id}-face`} y="26" fill={`url(#${id}-grain)`} stroke="none" opacity=".5" />
      <use href={`#${id}-disk`} />
      <path className={s.stored} d="m-95 17 22 12.7" stroke="var(--accent)" strokeWidth="4" />
      <g className={s.platter}>
        <ellipse cy="-2" rx="64" ry="34" fill="var(--side)" />
        <ellipse cy="-7" rx="64" ry="34" fill="var(--front)" />
        <g className={s.stored} stroke="none">
          <ellipse cy="-7" rx="64" ry="34" fill={`url(#${id}-sun)`} />
          <ellipse cy="-7" rx="64" ry="34" fill={`url(#${id}-print)`} />
        </g>
        {[17, 44, 54].map(r => <ellipse key={r} cy="-7" rx={r} ry={r * .53} stroke="#532d22" strokeWidth=".85" />)}
        <ellipse cy="-7" rx="12" ry="6" fill="var(--front)" />
        <ellipse cy="-7" rx="4" ry="2" fill="var(--socket)" stroke="none" />
      </g>
      <g className={s.arm}>
        <path d="M80 6 29-11 23-8 70 12Z" fill="var(--front)" />
        <ellipse cx="75" cy="9" rx="9" ry="5" fill="var(--side)" />
        <path d="m72 10 6-3" />
      </g>
    </g>
  );
}

function Sources({ id, terms }: { id: string; terms: readonly string[] }) {
  return (
    <>
      <g transform="translate(-274 0)" stroke="none">
        {terms.map((term, i) => {
          const y = (i - (terms.length - 1) / 2) * 48;
          return (
            <g key={term} className={s.row} style={{ animationDelay: `${i * 75}ms` }}>
              <path d={`M168 ${y}H196L264 0H380`} stroke="var(--accent)" strokeDasharray="4 6" strokeWidth="3" />
              <rect x="-16" y={y - 20} width="176" height="40" rx="6" fill="var(--accent-soft)" />
              <text x="72" y={y + 10} fill="var(--accent-ink)" textAnchor="middle" fontSize="28">{term}</text>
            </g>
          );
        })}
      </g>
      <Stack id={id} transform="translate(174 -70)" />
    </>
  );
}

type Props = { animate: boolean } & (
  | { scene: Setup; record: string }
  | { scene: "Capture" | "Recall" | "Store" }
  | { scene: "Index" | "Consolidate"; terms: readonly string[] }
);

// Crop the handoff to the active side so the smaller walkthrough uses the same motion paths.
const walkthroughViews = {
  Capture: "-33 10 700 306",
  Recall: "293 10 700 306",
  Index: "-330 -144 660 288",
  Consolidate: "-330 -144 660 288",
  Store: "-330 -144 660 288",
};

export function MemoryScene(props: Props) {
  const id = useId();
  const ref = useSceneVisibility<SVGSVGElement>();
  const { scene } = props;
  const viewBox = "record" in props ? "0 0 960 322" : walkthroughViews[props.scene];

  return (
    <svg ref={ref} className={`mono ${s.scene}`} data-scene={scene} data-animate={props.animate}
      viewBox={viewBox} fill="none" stroke="var(--ink)" strokeWidth="1.85"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <Parts id={id} computer={scene !== "Store" && !("terms" in props)} />
      {"terms" in props ? <Sources id={id} terms={props.terms} /> :
        props.scene === "Store" ? <Drive id={id} /> :
          <Handoff id={id} scene={props.scene} record={"record" in props ? props.record : undefined} />}
    </svg>
  );
}
