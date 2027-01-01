"use client";

import { useSyncExternalStore } from "react";
import grades from "@/public/benchmark-grades.json";
import runs from "@/public/benchmark-runs.json";
import { REPO_URL } from "@/lib/site";
import s from "./page.module.css";

type Suite = (typeof runs.suites)[number];

type BeamRun = (typeof grades.beam)[number];

const abilities = {
  abstention: "Abstention",
  contradiction_resolution: "Contradictions",
  event_ordering: "Event order",
  information_extraction: "Finding details",
  instruction_following: "Instructions",
  knowledge_update: "Updates",
  multi_session_reasoning: "Across sessions",
  preference_following: "Preferences",
  summarization: "Summaries",
  temporal_reasoning: "Time reasoning",
} satisfies Record<keyof BeamRun["byType"], string>;

const beamTabs = grades.beam.map(run => ({ id: run.tier.toLowerCase(), label: run.tier }));
const scored = (suite: Suite) => suite.mode !== "check" || (suite.id === "beam" && beamTabs.length > 0);
const groups = [
  { label: "Scored runs", suites: runs.suites.filter(scored) },
  { label: "Prompt checks", suites: runs.suites.filter(suite => !scored(suite)) },
].filter(group => group.suites.length);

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

function Chart({ name, labels, values, unit }: {
  name: string;
  labels: string[];
  values: number[];
  unit: "count" | "percent" | "score";
}) {
  const check = unit === "count";
  const best = Math.max(...values);
  const format = check ? count : unit === "score" ? (n: number) => n.toFixed(3) : percent;
  return (
    <figure className={s.chart} aria-label={name}>
      {labels.map((label, i) => (
        <div className={check ? s.check : s.bar} key={label} data-best={!check && values[i] === best || undefined}>
          <span>{label}</span>
          {!check && (
            <div className={s.track} aria-hidden="true">
              <div style={{ transform: "scaleX(" + values[i] + ")" }} />
            </div>
          )}
          <span className="mono">{format(values[i])}</span>
        </div>
      ))}
      {!check && (
        <div className={s.axis} aria-hidden="true">
          {[0, 25, 50, 75, 100].map(tick => <span key={tick}>{unit === "score" ? tick / 100 : tick + "%"}</span>)}
        </div>
      )}
    </figure>
  );
}

function BeamResults({ run }: { run: BeamRun }) {
  const keys = Object.keys(abilities) as (keyof BeamRun["byType"])[];
  return (
    <>
      <div aria-live="polite" aria-atomic="true">
        <div className={s.score}>
          <strong>{run.overall.toFixed(3)}</strong>
          <div>
            <b>Rubric score</b>
            <span>{count(run.retained)} of {count(run.questionCount)} questions scored</span>
          </div>
        </div>
        <Chart name={"BEAM " + run.tier + " ability scores"} labels={Object.values(abilities)}
          values={keys.map(key => run.byType[key])} unit="score" />
        <p className={s.insight}>
          The score averages all {keys.length} abilities. Including the {run.questionCount - run.retained} disputed
          questions gives {run.allQuestions.toFixed(3)}.
        </p>
      </div>
      <details className={s.method}>
        <summary>Method and code</summary>
        <p>Qwen 3.6 35B received prompts averaging {count(Math.round(run.input.mean))} tokens.
          Gemma 4 E4B graded each required fact. We averaged by conversation, then by ability.
          Event order measures coverage of events. Capped answers count as misses.</p>
        <p>Replay with <code>--reader-max-tokens {run.readerMaxTokens}</code>.</p>
        <ul>
          <li><span>Scoring code</span>
            <a href={REPO_URL + "/blob/" + run.scoringRevision + "/eval/runner/audit-local.ts"}
              aria-label={"Scoring code at " + run.scoringRevision.slice(0, 8)}>
              <code>{run.scoringRevision.slice(0, 8)}</code> ↗
            </a>
          </li>
          <li><span>{count(run.judgeCalls)} rubric checks</span><a href="/benchmark-grades.json" download>Run data ↓</a></li>
        </ul>
      </details>
    </>
  );
}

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
          {!check && (
            <span>
              {suite.rows[bestIndex].label}
              {suite.mode === "count" && " · " + count(view.values[bestIndex]) + "/" + count(view.n)}
            </span>
          )}
        </div>
        {delta > 0 && (
          <span className={s.delta}>+{delta.toFixed(2)} pts <span>vs Evidence</span></span>
        )}
      </div>
      <Chart name={suite.name + " " + view.metric} labels={suite.rows.map(row => row.label)}
        values={check ? view.values : ratios} unit={check ? "count" : "percent"} />
      <p className={s.insight}>{view.insight}</p>
    </div>
  );
}

export function Explorer() {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => "");
  const [id, split] = hash.slice(1).split("/");
  const suite = runs.suites.find((item) => item.id === id) ?? runs.suites[0];
  const view = suite.views.find((item) => item.id === split) ?? suite.views[0];
  const tier = split || beamTabs.at(-1)?.id;
  const beam = suite.id === "beam" && grades.beam.find(run => run.tier.toLowerCase() === tier);
  const tabs = suite.id === "beam" ? [...beamTabs, ...suite.views] : suite.views;
  const active = beam ? tier : view.id;
  const runner = ["personamem", "memoryagentbench"].includes(suite.id) ? suite.id + "-local" : suite.id;
  const revisions = suite.rows.map(({ revision }, i) =>
    i === 0 && "revision" in view && typeof view.revision === "string" ? view.revision : revision
  );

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
          <span className={s.meta}>
            {beam ? "Answers · " + beam.tier + " history" : suite.kind + " · " + count(view.n) + " " + view.unit}
          </span>
        </div>
        {tabs.length > 1 && (
          <nav className={s.switch} aria-label={suite.name + " results"}>
            {tabs.map((item) => (
              <a key={item.id} href={"#" + suite.id + "/" + item.id}
                aria-current={item.id === active ? "true" : undefined}>{item.label}</a>
            ))}
          </nav>
        )}
        {beam ? <BeamResults run={beam} /> : <>
          <Results suite={suite} view={view} />
          <details className={s.method} key={suite.id}>
            <summary>Method and code</summary>
            <p className={s.question}>{suite.question}</p>
            <p>{suite.method}</p>
            <ul>
              {suite.rows.map((row, i) => (
                <li key={row.label}>
                  <span>{row.label}</span>
                  {suite.mode === "count" && <span>{count(view.values[i])} / {count(view.n)}</span>}
                  <a href={REPO_URL + "/blob/" + revisions[i] + "/eval/runner/" + runner + ".ts"}>
                    <code>{revisions[i].slice(0, 8)}</code> ↗
                  </a>
                </li>
              ))}
            </ul>
          </details>
        </>}
      </div>
    </section>
  );
}
