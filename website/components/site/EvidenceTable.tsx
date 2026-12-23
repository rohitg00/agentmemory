"use client";

import { useState } from "react";
import { coveragePercent, limits, results, retrieval, type Cutoff } from "@/lib/retrieval";
import s from "./EvidenceTable.module.css";

const labels = { five: "Top 5", short: "400 tokens", long: "1,200 tokens" };

export function EvidenceTable() {
  const [cutoff, setCutoff] = useState<Cutoff>("short");
  return (
    <div>
      <div className={s.toolbar}>
        <h3>Evidence coverage</h3>
        <div className={s.options} role="group" aria-label="Retrieval cutoff">
          {limits.map(key => (
            <button key={key} type="button" aria-pressed={cutoff === key} aria-controls="coverage-table"
              onClick={() => setCutoff(key)}>{labels[key]}</button>
          ))}
        </div>
      </div>
      <table id="coverage-table" className={s.chart}>
        <caption className="sr-only">Complete evidence in the {retrieval.limits[cutoff].toLowerCase()}</caption>
        <thead>
          <tr>
            <th scope="col">System</th>
            {results.map(data => (
              <th key={data.name} scope="col">{data.name}<span>{data.n.toLocaleString("en-US")} questions</span></th>
            ))}
          </tr>
        </thead>
        <tbody>
          {retrieval.datasets[0].rows.map(({ tool }) => (
            <tr key={tool} data-candidate={tool === "AgentMemory" || undefined}>
              <th scope="row">{tool}</th>
              {retrieval.datasets.map(({ name, n, rows }) => {
                const hits = rows.find(row => row.tool === tool)![cutoff];
                const percent = coveragePercent(hits, n);
                return (
                  <td key={name}>
                    <div className={s.measure}>
                      <span className={s.track} aria-hidden="true">
                        <span style={{ transform: "scaleX(" + hits / n + ")" }} />
                      </span>
                      <span>{percent}<span className="sr-only"> ({hits} of {n})</span></span>
                    </div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className={s.margin} role="status" aria-atomic="true">
        AgentMemory covered {results.map((dataset, i) => {
          const { lead } = dataset[cutoff];
          return (
            <span key={dataset.name}>
              {i > 0 && " and "}
              <strong>{lead === 1 ? "one" : lead} more {dataset.name} {lead === 1 ? "question" : "questions"}</strong>
            </span>
          );
        })} than the next best system.
      </p>
    </div>
  );
}
