"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { allAnchor, answerAnchor, answerReport, benchmarks, displayScore, gradeReport, longMemEval, type Benchmark, type Result } from "@/lib/benchmark-scores";
import answers from "@/public/longmemeval-answers.json";
import { REPO_URL } from "@/lib/site";
import runs from "@/public/benchmark-runs.json";
import { coveragePercent, firsts, limits, results, total } from "@/lib/retrieval";
import { Competitors, cutoffLabels } from "./Competitors";
import s from "./ScoreComparison.module.css";

const integer = (n: number) => Math.round(n).toLocaleString("en-US");
const own = (r: Result) => r.name === "AgentMemory";
const tokenLabel = (r: Result) => r.tokens ? (r.estimate ? "≈" : "") + integer(r.tokens) + " tokens" : "Score only";
function visibleRows(b: Benchmark, peers: boolean) {
  if (peers) return b.results;
  return b.results.some(own) ? b.results.filter(r => own(r) || r.baseline) : [];
}
const groups: Record<string, { name: string; label: string }> = {
  "#longmemeval-s": { name: "LongMemEval-S", label: "Metric" },
  "#beam": { name: "BEAM", label: "History size" },
  "#personamem": { name: "PersonaMem", label: "History size" },
  "#atmbench": { name: "ATM-Bench", label: "Metric" },
  "#memoryagentbench": { name: "MemoryAgentBench", label: "Task" },
};
const families = [...new Set(benchmarks.map(b => b.local))].map(local => {
  const items = benchmarks.filter(b => b.local === local);
  const first = local === "#beam" ? [...items].reverse().find(item => item.run) ?? items[items.length - 1] : items[0];
  return { local, items, first, name: groups[local]?.name ?? first.name, label: groups[local]?.label };
});

function optionLabel(b: Benchmark) {
  if (b.local === "#longmemeval-s") return b === longMemEval ? "Answer accuracy" : "All sources at 5";
  if (b.local === "#atmbench") return b.name === "ATM-Bench" ? "Answer score" : "Recall@10";
  return b.name.replace(/^(BEAM|PersonaMem) /, "");
}
const views = ["Scores", "Score vs. context", "All benchmarks"] as const;
type View = typeof views[number];
const answerChart: { suite: Benchmark; view: View } = { suite: longMemEval, view: "Scores" };

function Bars({ suite, rows }: { suite: Benchmark; rows: Result[] }) {
  const hasTokens = rows.some(row => row.tokens !== undefined);
  return (
    <div className={s.chart}>
      <div className={s.grid} aria-hidden="true">
        {[1, .75, .5, .25, 0].map(tick => <span key={tick}>{suite.decimal ? tick : tick * 100 + "%"}</span>)}
      </div>
      <div className={s.columns} data-dense={rows.length > 7}>
        {rows.map(row => (
          <a key={row.name} className={s.series} data-own={own(row)} href={row.source}
            style={{ "--value": row.score * 100 + "%" } as CSSProperties}>
            <span className={s.bar}><strong>{displayScore(suite, row.score)}</strong></span>
            <span className={s.label}>
              <span className={s.name}>{row.name}<span aria-hidden="true">&nbsp;↗</span></span>
              <span className={s.tokens}>{hasTokens && tokenLabel(row)}</span>
            </span>
          </a>
        ))}
      </div>
    </div>
  );
}

function Context({ suite, rows }: { suite: Benchmark; rows: Result[] }) {
  const points = rows.filter(r => r.tokens !== undefined);
  const missing = rows.filter(r => r.tokens === undefined);
  const xTicks = points.some(row => row.tokens! < 1000) ? [100, 1000, 10000, 100000] : [1000, 10000, 100000, 1000000];
  const top = Math.max(suite.decimal ? 8 : 10, ...points.map(row => Math.ceil(10 * row.score)));
  const bottom = Math.min(suite.decimal ? 4 : 5, ...points.map(row => Math.floor(10 * row.score)));
  const yTicks = Array.from({ length: top - bottom + 1 }, (_, i) => (top - i) / 10);
  const y = (score: number) => 100 * (yTicks[0] - score) / (yTicks[0] - yTicks[yTicks.length - 1]) + "%";
  return (
    <div className={s.scatter}>
      <div className={s.plot} role="group" aria-label="Score by input size">
        {yTicks.map(tick => <span aria-hidden="true" className={s.rule} key={tick} style={{ top: y(tick) }}>
          <span>{suite.decimal ? tick.toFixed(1) : Math.round(100 * tick) + "%"}</span>
        </span>)}
        {xTicks.map((tick, i) => <span aria-hidden="true" key={tick} className={s.tick} style={{ left: 100 * i / (xTicks.length - 1) + "%" }}>
          {tick === 1000000 ? "1M" : tick >= 1000 ? tick / 1000 + "K" : tick}
        </span>)}
        {points.map((row, i) => {
          const left = 100 * Math.log10(row.tokens! / xTicks[0]) / (xTicks.length - 1);
          return (
            <div key={row.name} className={s.point} data-own={own(row)} data-position={row.label}
              style={{ left: left + "%", top: y(row.score) }}>
              <b aria-hidden="true">{i + 1}</b>
              <a href={row.source}>{row.name}<small>{displayScore(suite, row.score)} · {tokenLabel(row)}</small></a>
            </div>
          );
        })}
      </div>
      <p className={s.axis}>Reported context tokens · log scale</p>
      <ol className={s.legend} aria-label="Scores and input tokens per question">
        {points.map((row, i) => (
          <li key={row.name} data-own={own(row)}>
            <b>{i + 1}</b><a href={row.source}>{row.name}</a>
            <span>{displayScore(suite, row.score)} · {tokenLabel(row)}</span>
          </li>
        ))}
      </ol>
      {missing.length > 0 && <p className={s.missing}>Score only {missing.map(row =>
        <a key={row.name} href={row.source}>{row.name} {displayScore(suite, row.score)}</a>)}</p>}
    </div>
  );
}

function LocalResult({ suite }: { suite: Benchmark }) {
  const beam = runs.beamPreparation.tiers.find(t => "BEAM " + t.tier === suite.name);
  if (beam) return (
    <a className={s.localResult} href="#beam/runs">
      <strong>AgentMemory · Prompts only</strong>
      <span>{integer(beam.prepared)} prepared · {integer(beam.mean)} tokens on average <span aria-hidden="true">↓</span></span>
    </a>
  );
  const run = runs.suites.find(item => "#" + item.id === suite.local);
  if (!run) return <a className={s.localResult} href={suite.local}>AgentMemory · No comparable score</a>;
  const view = run.views.find(item => item.id === "tasks") ?? run.views[0];
  const value = view.values[0];
  const metric = view.metric === "All@10" ? "complete evidence in top 10"
    : view.id === "tasks" ? "complete evidence within 4,950 tokens" : view.metric.toLowerCase();
  const summary = run.mode === "check" ? "Prompts prepared"
    : run.mode === "mean" ? (value * 100).toFixed(2) + "% " + view.metric + " · " + run.rows[0].label
    : (100 * value / view.n).toFixed(2) + "% " + metric + " · " + integer(view.n) + " " + view.unit;
  return (
    <a className={s.localResult} href={suite.local}>
      <strong>AgentMemory · {run.mode === "check" ? "Pipeline check" : "Local retrieval"}</strong>
      <span>{summary} <span aria-hidden="true">↓</span></span>
    </a>
  );
}

const measured = benchmarks.flatMap(suite => {
  const local = suite.results.find(own);
  if (!local) return [];
  const best = suite.results.filter(r => !own(r) && !r.baseline).sort((a, b) => b.score - a.score)[0];
  return [{ suite, local, best }];
});

const unscored = benchmarks.filter(suite => !suite.results.some(own));
const highlights = [
  ...measured.filter(({ suite }) => suite === longMemEval || suite.name === "LoCoMo" || suite.name === "EventQA"),
  ...measured.filter(({ suite }) => suite.local === "#beam"),
];

function AnswerScores({ choose }: { choose: (suite: Benchmark) => void }) {
  return (
    <div id="answer-scores" className={s.highlights} role="region" aria-labelledby="answer-title">
      <div>
        <h2 id="answer-title">Graded answers</h2>
        <p>We self-hosted both models for LoCoMo and BEAM. Qwen 3.6 35B answered the questions and Gemma 4 E4B graded them.</p>
        <p>On LongMemEval-S, Claude Sonnet 5.5 answered and GPT-4o graded. EventQA checks the exact choice on full novels.</p>
        <p>Stronger readers could improve accuracy. We haven’t tested that change under the same conditions.</p>
      </div>
      <div>
        {highlights.map(({ suite, local }) => (
          <button type="button" key={suite.name} aria-controls="published-results" onClick={() => choose(suite)}>
            <span>{suite.name}<small>{suite.metric}</small></span>
            <span>{suite.run?.summary ?? `${answers.correct} of ${answers.questions} correct`}</span>
            <strong>{displayScore(suite, local.score)}</strong>
            <span aria-hidden="true">↓</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function ScoreRange({ peers, choose }: { peers: boolean; choose: (suite: Benchmark) => void }) {
  return (
    <section className={s.range} aria-labelledby="measured-scores">
      <h3 id="measured-scores">Measured scores</h3>
      <p>Compare scores within a row. {peers && "Models and budgets vary by study."}</p>
      <div className={s.rangeKey}>
        <span>AgentMemory</span>
        {peers && <span>Highest reported peer</span>}
      </div>
      {measured.map(({ suite, local, best }) => (
        <div className={s.rangeRow} key={suite.name}>
          <button type="button" aria-label={"Compare " + suite.name} onClick={() => choose(suite)}>
            {suite.name}&nbsp;<span aria-hidden="true">→</span>
          </button>
          <a className={s.ourScore} href={local.source} aria-label={"AgentMemory " + displayScore(suite, local.score)}>
            {displayScore(suite, local.score)}
          </a>
          <div className={s.rangeTrack} aria-hidden="true">
            <i style={{ width: local.score * 100 + "%" }} />
            {peers && best && <b style={{ left: best.score * 100 + "%" }} />}
          </div>
          {peers && best && <a className={s.peerScore} href={best.source}>
            <span>{best.name}</span> {displayScore(suite, best.score)}
          </a>}
        </div>
      ))}
      {unscored.length > 0 && <div className={s.unscored}>
        <span>No task score yet</span>
        {unscored.map(suite => <button key={suite.name} type="button" onClick={() => choose(suite)}>
          {suite.name} <span aria-hidden="true">→</span>
        </button>)}
      </div>}
    </section>
  );
}

function Overview({ peers, choose }: { peers: boolean; choose: (suite: Benchmark) => void }) {
  return (
    <div className={s.overview}>
      <div className={s.mini}>
        <h3><a href="#local-scores">AgentMemory <span aria-hidden="true">↑</span></a></h3>
        <p>Local evidence coverage · {firsts} of {total} wins</p>
        {results.map(dataset => <div key={dataset.name}>
          <h4>{dataset.name}</h4>
          {limits.map(key => (
            <a className={s.smallBar} data-own="true" key={key} href="#retrieval">
              <span>{cutoffLabels[key]}</span>
              <span><i style={{ width: 100 * dataset[key].hits / dataset.n + "%" }} /></span>
              {coveragePercent(dataset[key].hits, dataset.n)}
            </a>
          ))}
        </div>)}
      </div>
      {benchmarks.map(b => (
        <div className={s.mini} key={b.name}>
          <h3><button type="button" onClick={() => choose(b)}>{b.name}&nbsp;<span aria-hidden="true">→</span></button></h3>
          <p>{b.local === "#memoryagentbench" ? "MemoryAgentBench · " : ""}{b.metric}</p>
          {visibleRows(b, peers).map(row => (
            <a key={row.name} className={s.smallBar} data-own={own(row)} href={row.source}>
              <span>{row.name}</span>
              <span><i style={{ width: row.score * 100 + "%" }} /></span>
              {displayScore(b, row.score)}
            </a>
          ))}
          {!b.results.some(own) && <LocalResult suite={b} />}
        </div>
      ))}
    </div>
  );
}

export function ScoreComparison() {
  const [{ suite, view }, setChart] = useState(answerChart);
  const [peers, setPeers] = useState(true);
  const all = view === "All benchmarks";
  const rows = visibleRows(suite, peers);
  const { run } = suite;
  const family = families.find(f => f.local === suite.local)!;
  const hasContext = (b: Benchmark) => visibleRows(b, peers).filter(r => r.tokens).length >= 2;
  useEffect(() => {
    function sync(event?: HashChangeEvent) {
      // The router can restore a previous fragment before hashchange runs.
      const hash = event ? new URL(event.newURL).hash : location.hash;
      if (hash === "#" + answerAnchor) setChart(answerChart);
      else if (hash === "#" + allAnchor) setChart(chart => ({ ...chart, view: "All benchmarks" }));
    }
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  function changeChart(next: Benchmark, mode: View) {
    // A second click on the same fragment would not fire hashchange.
    const { hash } = location;
    if ((hash === "#" + answerAnchor && (next !== longMemEval || mode !== "Scores")) ||
        (hash === "#" + allAnchor && mode !== "All benchmarks")) {
      history.replaceState(history.state, "", "#score-comparison");
    }
    setChart({ suite: next, view: mode });
  }
  function changeView(v: View) {
    changeChart(v === "Score vs. context" && !hasContext(suite) ? longMemEval : suite, v);
  }
  function select(b: Benchmark) {
    changeChart(b, all || !hasContext(b) ? "Scores" : view);
  }
  function openDetail(b: Benchmark) {
    changeChart(b, "Scores");
    const heading = document.getElementById("comparison-heading");
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "start" });
  }
  return (
    <section id="score-comparison" className={s.section} aria-labelledby="comparison-heading">
      <AnswerScores choose={openDetail} />
      <header id={answerAnchor} className={s.header}>
        <h2 id="comparison-heading" tabIndex={-1}><span id={allAnchor}>Benchmark comparisons</span></h2>
        <div className={s.switch} role="group" aria-label="Chart view">
          {views.map(v => <button key={v} type="button" aria-label={v} aria-pressed={view === v}
            disabled={v === "Score vs. context" && !hasContext(all ? longMemEval : suite)}
            onClick={() => changeView(v)}>
            <span>{v}</span><span aria-hidden="true">{v === "All benchmarks" ? "All" : v === "Score vs. context" ? "Context" : v}</span>
          </button>)}
        </div>
      </header>
      <div className={s.panel}>
        <div className={s.controls}>
          <div role="group" aria-label="Published benchmark" className={s.tabs}>
            {families.map(f => <button type="button" key={f.local}
              aria-pressed={!all && family === f}
              onClick={() => select(family === f ? suite : f.first)}>
              {f.name}
            </button>)}
          </div>
          <select aria-label="Published benchmark" className={s.picker} value={all ? "" : suite.name}
            onChange={event => select(benchmarks.find(b => b.name === event.currentTarget.value)!)}>
            {all && <option disabled value="">All benchmarks</option>}
            {benchmarks.map(b => <option key={b.name}>{b.name}</option>)}
          </select>
          <Competitors checked={peers} controls="published-results" onChange={checked => {
            setPeers(checked);
            if (!checked && visibleRows(suite, false).filter(r => r.tokens).length < 2 && view === "Score vs. context") changeView("Scores");
          }} />
        </div>
        {!all && family.label && (
          <div className={s.tabs} role="group" aria-label={family.name + " " + family.label.toLowerCase()}>
            <span>{family.label}</span>
            {family.items.map(b => <button key={b.name} type="button" aria-pressed={b === suite}
              onClick={() => select(b)}>{optionLabel(b)}</button>)}
          </div>
        )}
        <div id="published-results" aria-live="polite">
          {all ? <>
            <ScoreRange peers={peers} choose={openDetail} />
            <details className={s.breakdown}>
              <summary>Results by benchmark</summary>
              <Overview peers={peers} choose={openDetail} />
            </details>
          </> : <>
            {run ? <div className={s.answer}>
              <a href={gradeReport}><b>AgentMemory</b> <strong>{displayScore(suite, run.score)}</strong></a>
              <span>{run.summary}</span>
              {run.tokens !== null && <span>{integer(run.tokens)} mean prompt tokens</span>}
            </div> : suite === longMemEval ? <div className={s.answer}>
              <a href={answerReport}><b>AgentMemory</b> <strong>{displayScore(suite, answers.accuracy)}</strong></a>
              <span>{answers.correct} of {answers.questions} correct</span>
              <span>{integer(answers.prompt.mean)} prompt tokens</span>
              <span>{answers.meanRetrievalMs.toFixed(2)} ms mean search</span>
            </div> : <LocalResult suite={suite} />}
            {rows.length > 0 && <>
              <div className={s.caption}>
                <strong>{suite.metric}</strong>
                <span>{run ? "Local evaluation" : suite === longMemEval ? "LongMemEval-S · custom reader" : "Published scores"}</span>
              </div>
              {view === "Score vs. context" ? <Context suite={suite} rows={rows} /> : <Bars suite={suite} rows={rows} />}
            </>}
            {run && <div className={s.run}>
              <span>{run.protocol}</span>
              <span className={s.runLinks}>
                {suite.local === "#beam" && <a href={"#beam/" + optionLabel(suite).toLowerCase()}>Ability scores ↓</a>}
                <a href={gradeReport} download>Run data ↓</a>
              </span>
            </div>}
            {suite === longMemEval && <div className={s.run}>
              <span>Claude Sonnet 5.5 · GPT-4o judge</span>
              <span>{answers.meanPackingMs.toFixed(2)} ms mean packing</span>
              <a href={answerReport} download>Run data ↓</a>
            </div>}
            {peers && rows.length > 0 && <p className={s.note}>Readers, judges and token budgets vary by study.</p>}
            {!peers && !rows.length && <p className={s.note}>No AgentMemory {suite.metric.toLowerCase()} yet.</p>}
          </>}
        </div>
        <details className={s.details}>
          <summary>Methods and sources</summary>
          {!all && run && <p>{run.method}</p>}
          {!all && peers && <p>{suite.note}</p>}
          {all && <p>BEAM and ATM answer scores range from 0 to 1. Retrieval measures evidence found before answering.</p>}
          <p>The <a href={gradeReport}>grading report</a> lists each reader, scoring method and input limit. To compare readers, keep the questions, evidence, input budget and judge fixed.</p>
          {(all || suite === longMemEval) && <>
            <p>The <a href={REPO_URL + "/tree/" + answers.revision + "/eval/runner/qa"}>AgentMemory run</a> used the cleaned LongMemEval-S split with a custom reader. It selected excerpts from the top {answers.k} sessions for every question, including abstentions. GPT-4o graded all {answers.questions} answers.</p>
            <p>We capped the user message at {integer(answers.prompt.cap)} tokens. Using o200k_base, it averaged {integer(answers.prompt.mean)} tokens. The provider counted {integer(answers.readerPromptTokens / answers.questions)} input tokens per call. Search time excludes packing, generation and judging.</p>
          </>}
          <p>Peer scores and context estimates come from <a href="https://supermemory.ai/research/">Supermemory’s research</a> and the studies linked from each score. For Mem0, we use <a href="https://mem0.ai/blog/the-token-efficient-memory-algorithm-now-has-temporal-reasoning">the updated answer scores</a>. The <a href="https://supermemory.ai/learner-1/">Learner-1 study</a> reports a separate private benchmark. Only its public results appear here. Token counts can cover different parts of a prompt. We omit points without a reported or estimated context size.</p>
          <p><a href="#retrieval">Local evidence coverage</a>, <a href="#reader-evidence">reader inputs</a> and <a href="#suites">the eight local suites</a> measure different stages.</p>
        </details>
      </div>
    </section>
  );
}
