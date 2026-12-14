"use client";

import { useState } from "react";
import { REPO_URL } from "@/lib/site";
import s from "./LocalFirst.module.css";

const setups = [
  {
    id: "local", name: "Local",
    body: "Connect Claude Code and Codex to one local server. Save a fix in either agent and search for it in the other. Keyword search needs no model key.",
    source: "Claude Code", store: "Local disk", target: "Codex",
    action: "Connect your agents", href: "/agents",
    example: "Codex reuses the original job ID to avoid duplicate exports.",
  },
  {
    id: "cloud", name: "Self-hosted",
    body: "Host one server for your cloud agents and background jobs. They can use MCP or call the HTTP API from Python, Go, Rust or TypeScript.",
    source: "Python job", store: "Your server", target: "Cloud agent",
    action: "See deployment options", href: REPO_URL + "/tree/main/deploy",
    example: "A cloud agent finds the failed export by its job ID.",
  },
  {
    id: "team", name: "Team feed",
    body: "Set up a team on a shared server. Publish a project decision to the feed so a teammate’s agent can read it before changing the code.",
    source: "Your agent", store: "Team feed", target: "Teammate",
    action: "See team tools", href: REPO_URL + "#mcp-server",
    example: "A teammate sees the retry rule before adding batch exports.",
  },
];

function MemoryPath({ setup }: { setup: (typeof setups)[number] }) {
  return (
    <figure className={s.diagram}>
      <svg viewBox="0 0 540 152" fill="none" aria-hidden="true">
        <defs>
          <pattern id="memory-dots" width="4" height="4" patternUnits="userSpaceOnUse">
            <path d="M0 0h1v1H0zM2 2h1v1H2z" fill="currentColor" />
          </pattern>
        </defs>
        <g stroke="currentColor" strokeWidth="1.5">
          <path d="M126 88h80m128 0h80" strokeDasharray="3 4" />
          <path d="m194 83 6 5-6 5m214-10 6 5-6 5" />
          <g fill="var(--surface)" strokeLinejoin="round">
            <rect x="43" y="51" width="82" height="58" rx="5" />
            <path d="M43 66h82M51 59h3m3 0h3m3 0h3" />
            <path d="m57 78 8 7-8 7m14 0h14" strokeWidth="2.5" stroke="var(--accent-ink)" />
            {setup.id === "cloud" ? (
              <g>
                <path d="M435 108a20 20 0 0 1 0-40A27 27 0 0 1 488 73a18 18 0 0 1-3 35Z" />
                <path d="m451 83 8 8 14-15" stroke="var(--accent-ink)" strokeWidth="3" />
              </g>
            ) : setup.id === "team" ? (
              <g>
                {[0, 34].map((x) => (
                  <g key={x} transform={`translate(${x})`}>
                    <circle cx="441" cy="68" r="16" />
                    <path d="M416 108a25 22 0 0 1 50 0Z" />
                    <path d="M435 68h12" stroke="var(--accent-ink)" strokeWidth="3" />
                  </g>
                ))}
              </g>
            ) : (
              <g>
                <rect x="427" y="43" width="74" height="58" rx="5" />
                <rect x="415" y="55" width="74" height="58" rx="5" />
                <path d="M427 70h48m-48 31h33" stroke="var(--muted)" />
                <path d="M427 80h36m-36 10h48" stroke="var(--accent-ink)" strokeWidth="3" />
              </g>
            )}
          </g>
        </g>
        <g stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
          {[48, 24, 0].map((offset) => (
            <g key={offset} transform={`translate(270 ${offset + 16})`}>
              <path d="M-64 32V44L0 76L64 44V32Z" fill="var(--surface)" />
              <path d="M0 64V76L64 44V32Z" fill="url(#memory-dots)" />
              <path d="M0 0 64 32 0 64-64 32Z" fill={offset ? "var(--surface)" : "var(--accent)"} />
              <path d="M-56 42l24 12" stroke={offset ? "var(--muted)" : "var(--accent)"} strokeWidth="3" />
            </g>
          ))}
        </g>
        <path d="m270 16 64 32-64 32-64-32Z" fill="url(#memory-dots)" opacity=".6" />
        <path d="m252 49 16 8 24-12" stroke="#422109" strokeWidth="5" strokeLinejoin="round" />
        <g key={setup.name} fill="var(--accent)">
          <rect x="145" y="84" width="8" height="8" className={s.packet} />
          <rect x="365" y="84" width="8" height="8" className={s.packet} />
        </g>
      </svg>
      <div className={s.labels}>
        <span>{setup.source}</span><strong>{setup.store}</strong><span>{setup.target}</span>
      </div>
      <figcaption className={s.descriptions}>
        {setups.map((item) => (
          <span key={item.name} aria-hidden={setup !== item}>{item.example}</span>
        ))}
      </figcaption>
    </figure>
  );
}

export function LocalFirst() {
  const [selected, setSelected] = useState(0);
  const setup = setups[selected];
  return (
    <section id="local" className="section" aria-labelledby="local-title">
      <div className={`wrap ${s.grid}`}>
        <div>
          <span className="eyebrow">Local and self-hosted</span>
          <h2 className="section-title" id="local-title">How agents share memory</h2>
          <div className={s.modes} role="group" aria-label="Explore memory setups">
            {setups.map(({ name }, index) => (
              <button key={name} type="button" aria-pressed={selected === index}
                aria-controls="setup-description" onClick={() => setSelected(index)}>{name}</button>
            ))}
          </div>
          <div className={s.descriptions} id="setup-description" aria-live="polite" aria-atomic="true">
            {setups.map((item) => (
              <div key={item.name} aria-hidden={setup !== item}>
                <p>{item.body}</p>
                <a href={item.href}>{item.action} <span aria-hidden="true">→</span></a>
              </div>
            ))}
          </div>
        </div>
        <MemoryPath setup={setup} />
      </div>
    </section>
  );
}
