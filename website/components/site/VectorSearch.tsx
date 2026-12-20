"use client";

import { useId, useState, type CSSProperties } from "react";
import { loginFix } from "./handoff-example";
import { useSceneVisibility } from "./useSceneVisibility";
import s from "./VectorSearch.module.css";

const filename = loginFix.file.split("/").at(-1)!;
const memories = [
  { id: "A", text: `Edited ${loginFix.file}.`, x: 92, y: 115, floor: 193 },
  { id: "B", text: `Tested ${filename} with ${loginFix.test}.`, x: 163, y: 220, floor: 260 },
  { id: "C", text: `${filename} renews the session before it expires.`, x: 240, y: 58, floor: 131 },
  { id: "D", text: loginFix.decision, x: 388, y: 115, floor: 193 },
  { id: "E", text: "Login failed after 15 minutes under load.", x: 317, y: 220, floor: 260 },
];

const examples = [
  {
    mode: "Keyword", query: filename, x: 190,
    matches: memories.filter(m => m.text.includes(filename)),
    explanation: <>Each match mentions <code>{filename}</code> by name.</>,
  },
  {
    mode: "Vector", query: "signed out too soon", x: 290,
    matches: memories.filter(m => ["C", "D", "E"].includes(m.id)),
    explanation: <>These records describe session expiry in different words.</>,
  },
];

function SearchMap({ example, animate }: { example: typeof examples[number]; animate: boolean }) {
  const id = useId();
  const ref = useSceneVisibility<SVGSVGElement>();
  const top = "M-32 0 0-18.5 32 0 0 18.5Z";

  return (
    <svg ref={ref} className={`mono ${s.map}`} viewBox="0 0 480 352" aria-hidden="true"
      data-animate={animate} fill="none" stroke="var(--ink)" strokeWidth="1.4" strokeLinejoin="round">
      <defs>
        <pattern id={id + "-grain"} width="5" height="5" patternUnits="userSpaceOnUse">
          <path d="M0 0h2v2H0zM3 3h1.5v1.5H3z" fill="var(--ink-2)" stroke="none" />
        </pattern>
        <pattern id={id + "-grid"} width="36" height="20.785" patternUnits="userSpaceOnUse">
          <path d="M0 0 36 20.785M36 0 0 20.785" stroke="var(--line-2)" strokeWidth=".8" />
        </pattern>
        <g id={id + "-points"} fill="var(--muted)" stroke="none">
          <path d="M-43 5h3v3h-3zM-30-4h2v2h-2zM-10-27h3v3h-3zM26-11h3v3h-3zM17 6h2v2h-2zM-9 12h2v2h-2zM4 18h3v3H4zM-40 32h2v2h-2z" />
          <circle cx="-20" cy="23" r="2.6" /><circle cx="12" cy="-9" r="2" /><circle cx="43" cy="6" r="2.2" />
        </g>
      </defs>
      <g transform="translate(240 74)">
        <path d="M-216 125v10L0 260l216-125v-10Z" fill="var(--surface)" />
        <path d="M0 250v10l216-125v-10Z" fill={`url(#${id}-grain)`} />
        <path d="M0 0 216 125 0 250-216 125Z" fill="var(--surface)" />
        <path d="M0 0 216 125 0 250-216 125Z" fill={`url(#${id}-grid)`} />
        <path d="m-202 138 20 11.55" stroke="var(--accent)" strokeWidth="3" />
        <path d="m-17 245 10 5.8m-16-9.2 2 1.1m-8-4.5 2 1" strokeWidth="2.2" />
      </g>
      <g opacity=".65">
        <use href={`#${id}-points`} transform="translate(118 68)" />
        <use href={`#${id}-points`} transform="translate(347 66) rotate(52)" />
        <use href={`#${id}-points`} transform="translate(99 176) rotate(-23)" />
        <use href={`#${id}-points`} transform="translate(396 168) rotate(145)" />
        <use href={`#${id}-points`} transform="translate(244 226) rotate(75)" />
      </g>
      {memories.map(({ id: letter, x, y, floor }) => (
        <g key={letter} transform={`translate(${x} ${floor})`}>
          <path d={top} fill={`url(#${id}-grain)`} opacity=".36" stroke="none" />
          <path d={`M0 0V${y - floor}`} strokeDasharray="2 3" stroke="var(--muted)" />
        </g>
      ))}
      <g key={example.mode}>
        <g transform={`translate(${example.x} 135)`}>
          <ellipse cy="64" rx="25" ry="14.4" fill="var(--accent-soft)" stroke="var(--accent)" />
          <path d="M0 0V64" stroke="var(--accent-ink)" strokeDasharray="3 3" />
          <circle cy="64" r="3" fill="var(--accent)" />
          {example.matches.map(({ id, x, y }, i) => (
            <g key={id} style={{ "--delay": `${130 + i * 80}ms`, "--to": `translate(${x - example.x}px, ${y - 135}px)` } as CSSProperties}>
              <path className={s.ray} d={`M0 0L${x - example.x} ${y - 135}`} stroke="var(--accent)" strokeWidth="2.5" />
              <circle className={s.signal} r="4.5" fill="var(--accent)" opacity="0" />
            </g>
          ))}
          <circle r="15" fill="var(--surface)" stroke="var(--accent-strong)" strokeWidth="2" />
          <circle r="9" fill="var(--accent)" />
          <circle r="17" className={s.pulse} stroke="var(--accent)" opacity="0" />
        </g>
        {memories.map(memory => {
          const { id: letter, x, y } = memory;
          const rank = example.matches.indexOf(memory);
          return (
            <g key={letter} transform={`translate(${x} ${y})`}>
              <g className={rank >= 0 ? s.hit : undefined} style={rank >= 0 ? { animationDelay: `${430 + rank * 80}ms` } : undefined}>
                <path d="M-32 0v10L0 28.5 32 10V0Z" fill="var(--surface)" />
                <path d="M0 18.5v10L32 10V0Z" fill={`url(#${id}-grain)`} />
                <path d={top} fill={rank >= 0 ? "#faf9f6" : "var(--surface)"} />
                <path d={top} className={s.lit} fill="var(--accent)" />
                <path d="m-26 9 9 5.2" strokeWidth="2.5" />
                <text y="6" textAnchor="middle" stroke="none" fontSize="18" fontWeight="650" fill="var(--ink)">{letter}</text>
              </g>
            </g>
          );
        })}
      </g>
    </svg>
  );
}

export function VectorSearch() {
  const [{ selected, animate }, setSearch] = useState({ selected: 0, animate: true });
  const example = examples[selected];

  return (
    <section id="search" className={s.search} aria-labelledby="search-title">
      <div>
        <span className="eyebrow">Search without an API key</span>
        <h2 id="search-title" className="section-title">Find a fix by file or symptom</h2>
        <p>Keyword search matches the filename. With local embeddings enabled, vector search can find the same fix from a description of the symptom.</p>
        <div className={s.queries} role="group" aria-label="Choose an example search">
          {examples.map(({ mode, query }, index) => (
            <button key={mode} type="button" aria-pressed={selected === index} aria-controls="search-matches"
              onClick={event => setSearch({ selected: index, animate: event.detail > 0 })}>
              <span>{mode}</span><code>{query}</code>
            </button>
          ))}
        </div>
        <noscript><p>Keyword example <code>{filename}</code></p></noscript>
      </div>
      <figure className={s.figure}>
        <SearchMap example={example} animate={animate} />
        <figcaption>The orange dot marks the query. Lines connect it to matching records.</figcaption>
      </figure>
      <div className={s.results} aria-live="polite" aria-atomic="true" id="search-matches">
        <h3>Example matches <span className="mono">{loginFix.project}</span></h3>
        <div className={s.lists}>
          {examples.map(item => (
            <div key={item.mode} aria-hidden={item !== example}>
              <ul>
                {item.matches.map(m => (
                  <li key={m.id}><span className="mono">{m.id}</span>{m.text}</li>
                ))}
              </ul>
              <p>{item.explanation}</p>
            </div>
          ))}
        </div>
        <a className="src" href="/benchmarks#retrieval">retrieval evaluation</a>
      </div>
    </section>
  );
}
