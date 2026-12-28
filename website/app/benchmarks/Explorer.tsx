"use client";

import { useSyncExternalStore } from "react";
import runs from "@/public/benchmark-runs.json";
import { REPO_URL } from "@/lib/site";
import s from "./page.module.css";

type Suite = (typeof runs.suites)[number];

const groups = [
  { label: "Measured results", suites: runs.suites.filter((suite) => suite.mode !== "check") },
  { label: "Pipeline checks", suites: runs.suites.filter((suite) => suite.mode === "check") },
];

const symbols: Record<string, string> = {
  atmbench: "M3 6h18v13H3z M3 7l9 6 9-6",
  longmemeval: "M4 4v16 M4 6h16 M4 12h10 M4 18h13 M18 10v4 M16 12h4",
  locomo: "M4 4h13v10H9l-5 4z M20 9v11l-4-3h-5",
  dolphinbench: "M4 12l5 5L20 6 M4 6h6 M14 18h6",
  personamem: "M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 20a8 6 0 0 1 16 0",
  beam: "M3 16l5-9 5 10 4-12 4 11",
  memoryagentbench: "M9 3h6v6H9z M3 15h6v6H3z M15 15h6v6h-6z M12 9v3 M6 15v-3h12v3",
  enterpriseragbench: "M4 20V4h11v16 M15 10h5v10 M2 20h20 M8 8h3 M8 12h3 M8 16h3",
};

function subscribe(change: () => void) {
  window.addEventListener("hashchange", change);
  return () => window.removeEventListener("hashchange", change);
}

const count = (n: number) => n.toLocaleString("en-US");
const percent = (ratio: number) => (ratio * 100).toFixed(2) + "%";

function Results({ suite, view }: { suite: Suite; view: Suite["views"][number] }) {
  const check = suite.mode === "check";
  const ratios = view.values.map((value) => suite.mode === "mean" ? value : value / view.n);
  const best = Math.max(...ratios);
  const bestIndex = ratios.indexOf(best);
  const baseline = suite.rows.findIndex((row) => row.label === "Evidence");
  const delta = baseline >= 0 ? (best - ratios[baseline]) * 100 : 0;
  return (
    <div aria-live="polite" aria-atomic="true">
      <div className={s.score}>
        <strong>{check ? count(view.n) : percent(best)}</strong>
        <div>
          <b>{view.metric}</b>
          <span>
              {check ? "Simulated answers" : suite.rows[bestIndex].label}
              {suite.mode === "count" && " · " + count(view.values[bestIndex]) + "/" + count(view.n)}
            </span>
        </div>
        {delta > 0 && (
          <span className={s.delta}>+{delta.toFixed(2)} pts <span>vs Evidence</span></span>
        )}
      </div>
      <figure className={s.chart} aria-label={suite.name + " " + view.metric}>
        {suite.rows.map((row, i) => (
          <div className={check ? s.check : s.bar} key={row.label} data-best={!check && ratios[i] === best || undefined}>
            <span>{row.label}</span>
            {!check && (
              <div className={s.track} aria-hidden="true">
                <div style={{ transform: "scaleX(" + ratios[i] + ")" }} />
              </div>
            )}
            <span className="mono">{check ? count(view.values[i]) : percent(ratios[i])}</span>
          </div>
        ))}
        {!check && (
          <div className={s.axis} aria-hidden="true">
            {[0, 25, 50, 75, 100].map((tick) => <span key={tick}>{tick}%</span>)}
          </div>
        )}
      </figure>
      <p className={s.insight}>{view.insight}</p>
    </div>
  );
}

export function Explorer() {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => "");
  const [id, split] = hash.slice(1).split("/");
  const suite = runs.suites.find((item) => item.id === id) ?? runs.suites[0];
  const view = suite.views.find((item) => item.id === split) ?? suite.views[0];

  return (
    <section className={s.explorer} aria-label="Benchmark results">
      <nav className={s.rail} aria-label="Choose a benchmark">
        {groups.map((group) => (
          <div key={group.label}>
            <p className={s.label}>{group.label}</p>
            {group.suites.map((item) => (
              <a key={item.id} href={"#" + item.id} aria-current={item === suite ? "true" : undefined}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
                  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d={symbols[item.id]} />
                </svg>
                {item.name}
              </a>
            ))}
          </div>
        ))}
      </nav>
      <label className={s.picker}>
        <span className={s.label}>Benchmark</span>
        <select value={suite.id} onChange={(e) => { window.location.hash = e.target.value; }}>
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.suites.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
      <div className={s.report}>
        <div className={s.top}>
          <h2>{suite.name}</h2>
          <span className={s.meta}>{suite.kind} · {count(view.n)} {view.unit}</span>
        </div>
        <p className={s.question}>{suite.question}</p>
        {suite.views.length > 1 && (
          <nav className={s.switch} aria-label={suite.name + " results"}>
            {suite.views.map((item) => (
              <a key={item.id} href={"#" + suite.id + "/" + item.id}
                aria-current={item === view ? "true" : undefined}>{item.label}</a>
            ))}
          </nav>
        )}
        <Results suite={suite} view={view} />
        {suite.id === "beam" && (
          <p className={s.insight}>
            A <a href={REPO_URL + "/blob/" + runs.beamPreparation.revision + "/docs/benchmarks/ci.md"}>separate prompt check</a> prepared
            all {count(runs.beamPreparation.tiers.reduce((n, t) => n + t.prepared, 0))} questions across the four sizes.
            The audit flags {runs.beamPreparation.tiers.reduce((n, t) => n + t.excluded, 0)} questions for exclusion before grading.
          </p>
        )}
        <details className={s.method} key={suite.id}>
          <summary>Method and source code</summary>
          <p>{suite.method}</p>
          <ul>
            {suite.rows.map((row, i) => (
              <li key={row.label}>
                <span>{row.label}</span>
                {suite.mode === "count" && <span>{count(view.values[i])} / {count(view.n)}</span>}
                <a href={REPO_URL + "/blob/" + row.revision + "/eval/runner/" + suite.id + ".ts"}>
                  <code>{row.revision.slice(0, 8)}</code> ↗
                </a>
              </li>
            ))}
          </ul>
        </details>
      </div>
    </section>
  );
}
