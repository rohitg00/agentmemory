"use client";

import { useState } from "react";
import { coveragePercent, limits, questions, retrieval } from "@/lib/retrieval";
import { labels, peers } from "./scores";
import s from "./Matchup.module.css";

const runs = retrieval.datasets[0].rows.filter(row => row.archived);
const cutoffs = { five: "Top 5 results", short: "400 tokens", long: "1,200 tokens" };

function Relay() {
  return (
    <svg viewBox="0 0 300 190" aria-hidden="true" fill="none">
      <defs>
        <pattern id="relay-dots" width="4" height="4" patternUnits="userSpaceOnUse">
          <path d="M0 0h1.5v1.5H0zM2 2h1v1H2z" fill="currentColor" />
        </pattern>
        <g id="station">
          <g stroke="currentColor">
            <path opacity=".5" strokeDasharray="1 6" d="M0 72h290M60 0v130M163 49v110M0 126h248" />
            <path d="M158 72h10m-5-5v10m82 36h8m-4-4v8" />
            {[14, 25, 38, 54, 72, 93].map(r =>
              <path key={r} strokeWidth="1.6" opacity={1 - r / 112}
                d={`M${60+r*.72} ${72-r*.7}a${r} ${r} 0 0 1 0 ${r*1.4}M${60-r*.72} ${72-r*.7}a${r} ${r} 0 0 0 0 ${r*1.4}`} />)}
            <path d="M45 146l15-68 15 68m-28-8 23-19-18-12 15-10m6 41-23-19 18-12-15-10" strokeWidth="2" />
          </g>
          <circle cx="60" cy="72" r="5" fill="currentColor" />
          <path fill="url(#relay-dots)" d="M0 136l52-17 55 29 19-5 42 20 41-8 26 18 48 17H0Z" />
          <path fill="currentColor" d="M0 154l33-7 21-13 18 4 32 22 39 5 27 13 66 12H0Z" />
          <path fill="var(--bg)" opacity=".65" d="M18 173h77v1H18zm60 7h56v1H78zm-73-20h43v1H5z" />
        </g>
      </defs>
      <use href="#station" />
    </svg>
  );
}

function Bar({ tool, n, hits, counts }: { tool: string; n: number; hits: number; counts: boolean }) {
  return (
    <div className={s.bar}>
      <span className="sr-only">{tool} </span>
      <div aria-hidden="true"><div style={{ transform: `scaleX(${hits / n})` }} /></div>
      <span>{counts ? hits.toLocaleString("en-US") : coveragePercent(hits, n)}</span>
    </div>
  );
}

export function Matchup({ count }: { count: number }) {
  const [other, setOther] = useState(runs[0].tool);
  const [counts, setCounts] = useState(false);
  const datasets = retrieval.datasets.map(({ name, n, rows }) => ({
    name,
    n,
    candidate: rows.find(row => row.tool === "AgentMemory")!,
    peer: rows.find(row => row.tool === other)!,
  }));
  const leads = datasets.reduce((sum, { candidate, peer }) =>
    sum + limits.filter(key => candidate[key] > peer[key]).length, 0);
  const guide = peers.find(key => other === labels[key] || other.startsWith(labels[key] + " "));
  return (
    <section className={`wrap ${s.match}`} aria-labelledby="matchup">
      <header className={s.hero}>
        <Relay />
        <svg viewBox="0 0 300 190" aria-hidden="true" fill="none"><use href="#station" /></svg>
        <span className="eyebrow">Compare memory tools</span>
        <h1 id="matchup" data-long={other.length > 11 || undefined}>AgentMemory <span>vs</span> <strong>{other}</strong></h1>
        <p>Compare local results across {questions} questions, or <a href="#features">browse all {count} comparisons</a> by feature.</p>
      </header>
      <div className={s.choices} role="group" aria-label="Compare AgentMemory with">
        {runs.map(({ tool }) => (
          <button key={tool} type="button" aria-pressed={tool === other} aria-controls="match-scores"
            onClick={() => setOther(tool)}>{tool}</button>
        ))}
      </div>
      <div className={s.top}>
        <h2>AgentMemory led in <span>{leads} of {datasets.length * limits.length}</span> tests</h2>
        <div className={s.legend}>
          <span>AgentMemory</span>
          <span>{other}</span>
        </div>
        <div className={s.units} role="group" aria-label="Score format">
          {["Percent", "Questions"].map((unit, i) => (
            <button key={unit} type="button" aria-pressed={counts === Boolean(i)}
              aria-controls="match-scores" onClick={() => setCounts(Boolean(i))}>{unit}</button>
          ))}
        </div>
      </div>
      <p className={s.scope}>Evidence coverage measures how often each system found every supporting passage within the limit.</p>
      <div className={s.charts} id="match-scores" aria-live="polite" aria-atomic="true">
        {datasets.map(({ name, n, candidate, peer }) => (
          <figure key={name}>
            <figcaption>{name}<span>{n.toLocaleString("en-US")} questions</span></figcaption>
            {limits.map(key => {
              const delta = candidate[key] - peer[key];
              return (
                <div key={key} className={s.pair}>
                  <div className={s.limit}>
                    <b>{cutoffs[key]}</b>
                    <span>{delta > 0 && "+"}{delta} {delta === 1 ? "question" : "questions"}</span>
                  </div>
                  <Bar tool={candidate.tool} n={n} hits={candidate[key]} counts={counts} />
                  <Bar tool={peer.tool} n={n} hits={peer[key]} counts={counts} />
                </div>
              );
            })}
          </figure>
        ))}
      </div>
      <div className={s.summary}>
        <p>We compared the {retrieval.version} candidate with archived local runs on development samples. The gap shows how many more questions AgentMemory covered. We didn’t score generated answers.</p>
        <div>
          {guide && <a href={"/vs/" + guide}>Compare with {other} <span aria-hidden="true">→</span></a>}
          <a href="#retrieval">All scores <span aria-hidden="true">↓</span></a>
          <a href="#coverage">Earlier runs <span aria-hidden="true">↓</span></a>
          <a href="/research/retrieval-budgets">Read the analysis <span aria-hidden="true">→</span></a>
        </div>
      </div>
    </section>
  );
}
