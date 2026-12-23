"use client";

import { useState } from "react";
import { REPO_URL } from "@/lib/site";
import { MemoryScene } from "./MemoryScene";
import s from "./LocalFirst.module.css";

const setups = [
  {
    id: "local", name: "Local",
    body: "Connect Claude Code and Codex to one local server. Save a fix in either agent and search for it in the other. Keyword search needs no model key.",
    source: "Claude Code", store: "Local disk", target: "Codex",
    action: "Connect your agents", href: "/agents",
    record: "#42", example: "Codex reuses job ID #42 to avoid a duplicate export.",
  },
  {
    id: "cloud", name: "Self-hosted",
    body: "Host one server for your cloud agents and background jobs. They can use MCP or call the HTTP API from Python, Go, Rust or TypeScript.",
    source: "Python job", store: "Your server", target: "Cloud agent",
    action: "See deployment options", href: REPO_URL + "/tree/main/deploy",
    record: "#42", example: "A cloud agent looks up failed export #42 on your server.",
  },
  {
    id: "team", name: "Team feed",
    body: "Set up a team on a shared server. Publish a project decision to the feed so a teammate’s agent can read it before changing the code.",
    source: "Your agent", store: "Team feed", target: "Teammate",
    action: "See team tools", href: REPO_URL + "#mcp-server",
    record: "↻", example: "A teammate sees the retry rule before adding batch exports.",
  },
] as const;

export function LocalFirst() {
  const [{ selected, animate }, setMode] = useState({ selected: 0, animate: true });
  const [replay, setReplay] = useState(0);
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
                aria-controls="setup-description" onClick={event => setMode({ selected: index, animate: event.detail > 0 })}>{name}</button>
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
        <figure className={s.diagram}>
          <MemoryScene key={setup.id + replay} scene={setup.id} animate={animate}
            record={setup.record} />
          <div className={s.labels}>
            <span>{setup.source}</span><strong>{setup.store}</strong><span>{setup.target}</span>
          </div>
          <figcaption>
            <div className={s.descriptions}>
              {setups.map(item => (
                <span key={item.name} aria-hidden={setup !== item}>{item.example}</span>
              ))}
            </div>
            <button className={s.replay} type="button" aria-label="Replay memory sharing" onClick={() => {
              setMode({ selected, animate: true });
              setReplay(replay + 1);
            }}>
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor"
                strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 4v5h5M3.2 8.6a7 7 0 1 1 1.1 5.5" />
              </svg>
            </button>
          </figcaption>
        </figure>
      </div>
    </section>
  );
}
