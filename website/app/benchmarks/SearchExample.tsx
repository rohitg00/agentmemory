"use client";

import { useState } from "react";
import s from "./page.module.css";

const searches = [
  {
    label: "Museum visit",
    question: "Find my photos from the university museum in Newcastle.",
    id: "500f1059-8d20-4bd7-be43-32ef39bee511",
    total: 6,
    hybrid: [1, 2, 3, 5, 6, 7],
    lexical: [1, 3, 4, 5, 9],
    note: "Both methods put a museum photo first. Only hybrid search found all six.",
  },
  {
    label: "Food photos",
    question: "Which food photos did I take in Hengyang?",
    id: "0fba0d4e-f46d-4275-aca4-31a2e21673a2",
    total: 3,
    hybrid: [1, 4],
    lexical: [],
    note: "Hybrid search recovered two of the three photos from their descriptions. Both methods missed the third.",
  },
  {
    label: "Event date",
    question: "When is the next History Society event at Peterhouse?",
    id: "71f6ac4e-5534-4315-8d88-4fdf32fc4821",
    total: 1,
    hybrid: [],
    lexical: [1],
    note: "Keyword search put the right email first. Hybrid search missed it entirely in the first ten results.",
  },
];

export function SearchExample() {
  const [query, select] = useState(searches[0]);
  return (
    <section className={s.example} aria-labelledby="example-heading">
      <div>
        <span className="eyebrow">ATM-Bench</span>
        <h2 id="example-heading">Inside a search</h2>
        <p>Each square is a search result, in rank order. Orange marks a source the question needs.</p>
        <a className={s.link} href={"https://huggingface.co/datasets/Jingbiao/ATM-Bench/blob/78e826dc07e97466b2f54443831ef9a83ab8b27c/data/atm-bench/atm-bench.json"}>
          Original questions ↗
        </a>
      </div>
      <div className={s.trace}>
        <div className={s.switch} role="group" aria-label="Example search">
          {searches.map((item) => (
            <button key={item.id} aria-pressed={item === query} onClick={() => select(item)}>{item.label}</button>
          ))}
        </div>
        <div aria-live="polite">
          <h3>{query.question}</h3>
          {([["Local hybrid", query.hybrid], ["Scoped BM25", query.lexical]] as const).map(([name, ranks]) => (
            <div className={s.ranks} key={name}>
              {name}
              <div aria-hidden="true">
                {Array.from({ length: 10 }, (_, i) => (
                  <span key={i} data-match={ranks.includes(i + 1) || undefined}>{i + 1}</span>
                ))}
              </div>
              <span className="mono">{ranks.length}/{query.total}</span>
              <span className="sr-only">{ranks.length > 0 && " at positions " + ranks.join(", ")}</span>
            </div>
          ))}
          <p>{query.note}</p>
          <small className="mono">Paraphrased · Question {query.id.slice(0, 8)}</small>
        </div>
      </div>
    </section>
  );
}
