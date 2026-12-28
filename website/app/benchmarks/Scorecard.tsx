"use client";

import { useState } from "react";
import { coveragePercent, limits, results, retrieval, type Cutoff } from "@/lib/retrieval";
import { Competitors, cutoffLabels } from "./Competitors";
import s from "./ScoreComparison.module.css";

function QuestionGrid({ n, hits }: { n: number; hits: number }) {
  const columns = Math.ceil(Math.sqrt(2.2 * n));
  function marks(count: number) {
    return Array.from({ length: Math.ceil(count / columns) }, (_, i) => {
      const cells = Math.min(columns, count - i * columns);
      return `M0 ${i * 5 + 2}h${5 * cells}`;
    }).join("");
  }
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${5 * columns} ${5 * Math.ceil(n / columns)}`}
      fill="none" strokeWidth="4" strokeDasharray="4 1">
      <path stroke="var(--line-2)" d={marks(n)} />
      <path stroke="var(--bar)" d={marks(hits)} />
    </svg>
  );
}

export function Scorecard() {
  const [cutoff, setCutoff] = useState<Cutoff>("short");
  const [peers, setPeers] = useState(true);
  const within = retrieval.limits[cutoff].toLowerCase();
  const extra = results.reduce((sum, dataset) => sum + dataset[cutoff].lead, 0);
  return (
    <section id="local-scores" className={s.local} aria-labelledby="score-title">
      <div className={s.panel}>
        <div className={s.controls}>
          <h2 id="score-title">Evidence coverage</h2>
          <div className={s.switch} role="group" aria-label="Retrieval cutoff">
            {limits.map(key => (
              <button key={key} type="button" aria-controls="score-grids" aria-pressed={cutoff === key}
                onClick={() => setCutoff(key)}>{cutoffLabels[key]}</button>
            ))}
          </div>
          <Competitors checked={peers} onChange={setPeers} controls="score-grids" />
        </div>
        <div id="score-grids" className={s.grids}>
          {retrieval.datasets.map(({ name, n, rows }, index) => {
            const { hits, lead } = results[index][cutoff];
            const ordered = rows.filter(row => row.archived || row.tool === "AgentMemory")
              .sort((a, b) => b[cutoff] - a[cutoff]);
            const bestPeer = ordered.find(row => row.archived)!;
            return (
              <figure key={name}>
                <figcaption>
                  <div>
                    <h3>{name}</h3>
                    <span>{hits.toLocaleString("en-US")} of {n.toLocaleString("en-US")} questions</span>
                  </div>
                  <strong>{coveragePercent(hits, n)}</strong>
                </figcaption>
                {peers ? (
                  <ol className={s.ranking} aria-label={name + " at " + cutoffLabels[cutoff]}>
                    {ordered.map((row) => (
                      <li key={row.tool} data-own={row.tool === "AgentMemory"}>
                        <span className={s.rank}>#{ordered.findIndex(r => r[cutoff] === row[cutoff]) + 1}</span>
                        <span>{row.tool}</span>
                        <div className={s.track} aria-hidden="true">
                          <i style={{ transform: "scaleX(" + row[cutoff] / n + ")" }} />
                        </div>
                        <span className={s.value}>{coveragePercent(row[cutoff], n)}</span>
                      </li>
                    ))}
                  </ol>
                ) : <QuestionGrid n={n} hits={hits} />}
                <div className={s.margin}>
                  {peers ? <><b>{lead > 0 && "+"}{lead} {Math.abs(lead) === 1 ? "question" : "questions"}</b> vs. {bestPeer.tool}</>
                    : <>AgentMemory · One square per question</>}
                </div>
              </figure>
            );
          })}
        </div>
        <div className={s.foot}>
          <p aria-live="polite">
            {peers ? <>AgentMemory {retrieval.version} found all sources for <strong>{Math.abs(extra)} {extra >= 0 ? "more" : "fewer"} questions</strong> than the best archived peer within the {within}.</>
              : <>Orange marks questions where AgentMemory retrieved every source within the {within}.</>}
          </p>
          <a href="/research/retrieval-budgets">Read the study <span aria-hidden="true">→</span></a>
        </div>
      </div>
    </section>
  );
}
