"use client";

import { useState } from "react";
import { coveragePercent, firsts, limits, questions, results, retrieval, total, type Cutoff } from "@/lib/retrieval";
import s from "./page.module.css";

const labels = { five: "Top 5", short: "400 tokens", long: "1,200 tokens" };

function QuestionGrid({ n, hits }: { n: number; hits: number }) {
  const columns = n <= 200 ? 32 : 88;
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
  const extra = results.reduce((sum, dataset) => sum + dataset.short.lead, 0);
  return (
    <section className={s.overview} aria-labelledby="score-title">
      <div className={s.top}>
        <h2 id="score-title">First in {firsts} of {total} local retrieval tests</h2>
        <div className={s.switch} role="group" aria-label="Retrieval cutoff">
          {limits.map(key => (
            <button key={key} type="button" aria-controls="score-grids" aria-pressed={cutoff === key}
              onClick={() => setCutoff(key)}>{labels[key]}</button>
          ))}
        </div>
      </div>
      <p className={s.key}>We tested {questions} questions on HotpotQA and LoCoMo. At 400 tokens, AgentMemory {retrieval.version} found all the evidence for {extra} more questions than the best archived local run across both datasets. Each orange square marks one complete result. <a href="/research/retrieval-budgets">Read the analysis →</a></p>
      <div id="score-grids" className={s.grids} aria-live="polite" aria-atomic="true">
        {results.map(dataset => {
          const { name, n } = dataset;
          const { hits, runnerUp, lead } = dataset[cutoff];
          return (
            <figure key={name}>
              <figcaption>
                <span>{name}<small>{hits.toLocaleString("en-US")} of {n.toLocaleString("en-US")} questions</small></span>
                <strong>{coveragePercent(hits, n)}</strong>
              </figcaption>
              <QuestionGrid n={n} hits={hits} />
              <div className={s.margin}>
                <b>{lead > 0 ? "+" : ""}{lead} {lead === 1 ? "question" : "questions"}</b>
                <span>Best archived run · {coveragePercent(runnerUp, n)}</span>
              </div>
            </figure>
          );
        })}
      </div>
    </section>
  );
}
