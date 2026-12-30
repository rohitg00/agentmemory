"use client";

import { useState } from "react";
import { REPO_URL } from "@/lib/site";
import type runs from "@/public/benchmark-runs.json";
import s from "./TrajectoryReport.module.css";

const metrics = [
  { key: "complete", label: "Evidence", description: "Questions with every reference phrase in the prompt. Higher is better." },
  { key: "searchP95Ms", label: "Latency", description: "Search latency at the 95th percentile, before packing. Lower is better." },
  { key: "totalCpuMs", label: "CPU", description: "Mean CPU time per question for search and prompt packing. Lower is better." },
  { key: "setupCpuMs", label: "Setup", description: "CPU time to read histories, extract text and build all indexes, once per tier. Lower is better." },
  { key: "peakRssMiB", label: "Memory", description: "Peak memory for the entire local process, including the index. Lower is better." },
] as const;

type Metric = typeof metrics[number];
type Evidence = typeof runs.trajectoryEvidence;

function valueLabel(metric: Metric, n: number, eligible: number) {
  if (metric.key === "complete") return n + " / " + eligible;
  if (metric.key === "setupCpuMs") return (n / 1000).toFixed(2) + " s";
  if (metric.key === "peakRssMiB") return Math.round(n).toLocaleString("en-US") + " MiB";
  return n.toFixed(2) + " ms";
}

function difference(metric: Metric, raw: number, changed: number) {
  if (metric.key === "complete") return (changed > raw ? "+" : "") + (changed - raw) + " questions";
  const delta = (changed - raw) / raw;
  return (delta * 100).toFixed(1) + "%";
}

export function TrajectoryReport({ data }: { data: Evidence }) {
  const [metric, setMetric] = useState<Metric>(metrics[0]);
  const { cap, tiers, prepared, withImages, eligible } = data;
  const limit = metric.key === "complete"
    ? eligible
    : Math.max(...tiers.flatMap(t => [t.raw[metric.key], t.changes[metric.key]]));

  return (
    <div className={s.history} id="longmemeval-v2">
      <div className={s.heading}>
        <h2>LongMemEval-V2</h2>
        <div className={s.picker} role="group" aria-label="LongMemEval-V2 metric">
          {metrics.map(item => (
            <button key={item.key} type="button" aria-pressed={item.key === metric.key} onClick={() => setMetric(item)}>
              {item.label}
            </button>
          ))}
        </div>
      </div>
      <p>We searched browser histories twice. One index keeps the accessible page text at each step. The other keeps changed controls, nearby labels and the target of each action. Both use the same {cap.toLocaleString("en-US")}-token limit.</p>
      <div aria-live="polite" aria-atomic="true">
        <div className={s.charts}>
          {tiers.map(t => (
            <figure key={t.tier}>
              <figcaption>
                <strong>{t.tier}</strong>
                <span>{difference(metric, t.raw[metric.key], t.changes[metric.key])}</span>
              </figcaption>
              {(["raw", "changes"] as const).map(view => (
                <div key={view} className={s.row}>
                  <span>{view === "raw" ? "Full pages" : "Changed controls"}</span>
                  <span className={s.bar} aria-hidden="true">
                    <span style={{ transform: "scaleX(" + t[view][metric.key] / limit + ")" }} />
                  </span>
                  <b>{valueLabel(metric, t[view][metric.key], eligible)}</b>
                </div>
              ))}
            </figure>
          ))}
        </div>
        <p className={s.caption}>{metric.description}</p>
      </div>
      <p className={s.note}>We timed all {prepared} questions per tier on one machine. The evidence check covers {eligible} text questions with reference phrases. It excludes {withImages} with screenshots and {prepared - withImages - eligible} that use other scoring rules. No model generated or graded answers. <a href={REPO_URL + "/commit/" + data.revision}>Build {data.revision.slice(0, 7)}</a> · <a href="/benchmark-runs.json">Run data</a></p>
    </div>
  );
}
