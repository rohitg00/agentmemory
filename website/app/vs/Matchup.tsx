"use client";

import { useState } from "react";
import { coveragePercent, limits, questions, retrieval } from "@/lib/retrieval";
import { labels, peers } from "./scores";
import s from "./Matchup.module.css";

const runs = retrieval.datasets[0].rows.filter(row => row.archived);
const cutoffs = { five: "Top 5 results", short: "400 tokens", long: "1,200 tokens" };

function Relay() {
  return (
    <svg viewBox="0 0 500 224" aria-hidden="true" fill="none">
      <defs>
        <g id="relay-tower" stroke="currentColor" strokeWidth="3" strokeLinejoin="round">
          <path d="M-22 103 0 0l22 103M-21 96l35-30-22-27h16l-22 27 35 30M-14 66h28" />
          <circle r="5" fill="currentColor" />
          {[18, 33, 48].map(r => (
            <path key={r} d={`M${-r*.8} ${-r*.6}a${r} ${r} 0 0 0 0 ${r*1.2}M${r*.8} ${-r*.6}a${r} ${r} 0 0 1 0 ${r*1.2}`} />
          ))}
        </g>
      </defs>
      <circle cx="365" cy="118" r="91" fill="var(--accent)" />
      <path fill="var(--bg)" d="M400 100h60v3h-60zM424 111h36v4h-36zM407 125h53v6h-53z" />
      <use href="#relay-tower" transform="translate(131 54)" />
      <use href="#relay-tower" transform="translate(348 95) scale(.78)" />
      <path fill="var(--accent)" d="m137 174 77-22 21-17 15 5 30-17 65 45 66 56H130Z" />
      <path fill="var(--bg)" d="m191 191 45-52-11 24 24-19-16 24 46-40-25 42 13-6-12 27Z" />
      <path fill="currentColor" d="m0 224 48-20 30-26 27-18 15-9 33-3 43 21 49 31 41-15 29-18 51-3 47 18 53 29 34 13Z" />
      <path fill="var(--bg)" d="m36 224 48-42 39-26-28 30 13-4-24 13-22 29ZM155 155l67 45-44-21 14 15ZM202 224l76-30 44-21-38 28 13-4-32 27ZM375 173l51 36-31-12Z" />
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
        <span className="eyebrow">Compare memory tools</span>
        <h1 id="matchup">AgentMemory <br /><span>vs</span> {other}</h1>
        <p>Compare local retrieval on {questions} questions or <a href="#features">browse all {count} comparisons</a>.</p>
        <Relay />
      </header>
      <div className={s.choices} role="group" aria-label="Compare AgentMemory with">
        {runs.map(({ tool }) => (
          <button key={tool} type="button" aria-pressed={tool === other} aria-controls="match-scores"
            onClick={() => setOther(tool)}>{tool}</button>
        ))}
      </div>
      <div className={s.top}>
        <h2>AgentMemory led in <span>{leads} of {datasets.length * limits.length}</span> tests</h2>
        <div className={s.units} role="group" aria-label="Score format">
          {["Percent", "Questions"].map((unit, i) => (
            <button key={unit} type="button" aria-pressed={counts === Boolean(i)}
              aria-controls="match-scores" onClick={() => setCounts(Boolean(i))}>{unit}</button>
          ))}
        </div>
        <p className={s.scope}>A hit requires every supporting passage within the cutoff.</p>
        <div className={s.legend}>
          <span>AgentMemory</span>
          <span>{other}</span>
        </div>
      </div>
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
        <p>We compared the {retrieval.version} candidate with archived local runs on development samples. Scores measure retrieval only.</p>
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
