"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { answerAnchor, answerReport, beamTiers, benchmarks, displayScore, longMemEval, type Benchmark, type Result } from "@/lib/benchmark-scores";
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
const defaultBeam = beamTiers[beamTiers.length - 1];
const families = benchmarks.filter(b => !beamTiers.includes(b) || b === defaultBeam);
const views = ["Scores", "Score vs. context", "All benchmarks"] as const;
type View = typeof views[number];
const answerChart: { suite: Benchmark; view: View } = { suite: longMemEval, view: "Scores" };

function Bars({ suite, rows }: { suite: Benchmark; rows: Result[] }) {
  return (
    <div className={s.chart}>
      <div className={s.grid} aria-hidden="true">
        {[1, .75, .5, .25, 0].map(tick => <span key={tick}>{suite.decimal ? tick : tick * 100 + "%"}</span>)}
      </div>
      <div className={s.columns}>
        {rows.map(row => (
          <a key={row.name} className={s.series} data-own={own(row)} href={row.source}
            style={{ "--value": row.score * 100 + "%" } as CSSProperties}>
            <span className={s.bar}><strong>{displayScore(suite, row.score)}</strong></span>
            <span className={s.label}>
              <span className={s.name}>{row.name}<span aria-hidden="true">&nbsp;↗</span></span>
              <span className={s.tokens}>{tokenLabel(row)}</span>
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
  const xTicks = suite.name === "LoCoMo" ? [100, 1000, 10000, 100000] : [1000, 10000, 100000, 1000000];
  const yTicks = suite.decimal ? [.8, .7, .6, .5, .4] : [1, .9, .8, .7, .6, .5];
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
    <a className={s.localResult} href="#beam">
      <strong>AgentMemory · Prompts only</strong>
      <span>{integer(beam.prepared)} prepared · {integer(beam.mean)} tokens on average <span aria-hidden="true">↓</span></span>
    </a>
  );
  const run = runs.suites.find(item => "#" + item.id === suite.local);
  if (!run) return <a className={s.localResult} href={suite.local}>AgentMemory · No comparable score</a>;
  const view = run.views[0];
  const value = view.values[0];
  const metric = view.metric === "All@10" ? "complete evidence in top 10" : view.metric.toLowerCase();
  const summary = run.mode === "check" ? "Simulation only · no quality score"
    : run.mode === "mean" ? (value * 100).toFixed(2) + "% " + view.metric + " · " + run.rows[0].label
    : (100 * value / view.n).toFixed(2) + "% " + metric + " · " + integer(view.n) + " " + view.unit;
  return (
    <a className={s.localResult} href={suite.local}>
      <strong>AgentMemory · {run.mode === "check" ? "Pipeline check" : "Local retrieval"}</strong>
      <span>{summary} <span aria-hidden="true">↓</span></span>
    </a>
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
          <h3><button type="button" onClick={() => choose(b)}>{b.name} <span aria-hidden="true">→</span></button></h3>
          <p>{b.metric}</p>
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
  const hasOwn = suite.results.some(own);
  const isBeam = beamTiers.includes(suite);
  const hasContext = (b: Benchmark) => visibleRows(b, peers).filter(r => r.tokens).length >= 2;
  useEffect(() => {
    function sync() {
      if (location.hash === "#" + answerAnchor) setChart(answerChart);
    }
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  function changeChart(next: Benchmark, mode: View) {
    // A second click on the same fragment would not fire hashchange.
    if (location.hash === "#" + answerAnchor && (next !== longMemEval || mode !== "Scores")) {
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
  return (
    <section id="score-comparison" className={s.section} aria-labelledby="comparison-heading">
      <header id={answerAnchor} className={s.header}>
        <h2 id="comparison-heading">Answer and task scores</h2>
        <div className={s.switch} role="group" aria-label="Chart view">
          {views.map(v => <button key={v} type="button" aria-label={v} aria-pressed={view === v}
            disabled={v === "Score vs. context" && !hasContext(suite) && !all}
            onClick={() => changeView(v)}>
            <span>{v}</span><span aria-hidden="true">{v === "All benchmarks" ? "All" : v === "Score vs. context" ? "Context" : v}</span>
          </button>)}
        </div>
      </header>
      <p className={s.intro}>These studies use different readers, judges and prompts. Select a score to check its source.</p>
      <div className={s.panel}>
        <div className={s.controls}>
          <div role="group" aria-label="Published benchmark" className={s.tabs}>
            {families.map(b => <button type="button" key={b.name}
              aria-pressed={!all && (b === defaultBeam ? isBeam : b === suite)}
              onClick={() => select(b === defaultBeam && isBeam ? suite : b)}>
              {b === defaultBeam ? "BEAM" : b.name}
            </button>)}
          </div>
          <select aria-label="Published benchmark" className={s.picker} value={all ? "" : suite.name}
            onChange={event => select(benchmarks.find(b => b.name === event.currentTarget.value)!)}>
            {all && <option disabled value="">All benchmarks</option>}
            {benchmarks.map(b => <option key={b.name}>{b.name}</option>)}
          </select>
          <Competitors checked={peers} controls="published-results" onChange={checked => {
            setPeers(checked);
            if (!checked && !hasOwn && view === "Score vs. context") changeView("Scores");
          }} />
        </div>
        {!all && isBeam && (
          <div className={s.tabs} role="group" aria-label="BEAM history size">
            <span>History size</span>
            {beamTiers.map(b => <button key={b.name} type="button" aria-pressed={b === suite}
              onClick={() => select(b)}>{b.name.replace("BEAM ", "")}</button>)}
          </div>
        )}
        <div id="published-results" aria-live="polite">
          {all ? <>
            <Overview peers={peers} choose={select} />
            <p className={s.note}>Compare bars within each chart. BEAM and ATM-Bench use a 0 to 1 scale. Scores come from separate studies. Local retrieval results measure evidence found before an answer is written.</p>
          </> : <>
            {hasOwn ? <div className={s.answer}>
              <a href={answerReport}><b>AgentMemory</b> <strong>{displayScore(suite, answers.accuracy)}</strong></a>
              <span>{answers.correct} of {answers.questions} correct</span>
              <span>{integer(answers.prompt.mean)} prompt tokens</span>
              <span>{answers.meanRetrievalMs.toFixed(2)} ms mean search</span>
            </div> : <LocalResult suite={suite} />}
            {rows.length > 0 && <>
              <div className={s.caption}>
                <strong>{suite.metric}</strong>
                <span>{hasOwn ? "LongMemEval-S · custom reader" : "Other studies · AgentMemory unscored"}</span>
              </div>
              {view === "Score vs. context" ? <Context suite={suite} rows={rows} /> : <Bars suite={suite} rows={rows} />}
            </>}
            {hasOwn && <div className={s.run}>
              <span>Claude Sonnet 5.5 · GPT-4o judge</span>
              <span>{answers.meanPackingMs.toFixed(2)} ms mean packing</span>
              <a href={answerReport} download>Run data ↓</a>
            </div>}
            {hasOwn && view === "Score vs. context" && <p className={s.note}>
              AgentMemory counts {integer(answers.prompt.mean)} tokens in the user message. The provider counted {integer(answers.readerPromptTokens / answers.questions)} input tokens per call. Token counts vary by method.
            </p>}
            <p className={s.note}>{peers ? suite.note : hasOwn ? "AgentMemory and the full-history baseline." : "AgentMemory has no published " + suite.metric.toLowerCase() + " for this run."}</p>
          </>}
        </div>
        <details className={s.details}>
          <summary>Methods and sources</summary>
          <p>The <a href={REPO_URL + "/tree/" + answers.revision + "/eval/runner/qa"}>AgentMemory run</a> used the cleaned LongMemEval-S split with a custom reader. It selected excerpts from the top {answers.k} sessions for every question, including abstentions. GPT-4o graded all {answers.questions} answers.</p>
          <p>We capped the user message at {integer(answers.prompt.cap)} tokens. Using o200k_base, it averaged {integer(answers.prompt.mean)} tokens. The provider counted {integer(answers.readerPromptTokens / answers.questions)} input tokens per call. Search time excludes packing, generation and judging.</p>
          <p>Peer scores and context estimates come from <a href="https://supermemory.ai/research/">Supermemory’s research</a> and the studies linked from each score. For Mem0, we use <a href="https://mem0.ai/blog/the-token-efficient-memory-algorithm-now-has-temporal-reasoning">the updated answer scores</a>. The <a href="https://supermemory.ai/learner-1/">Learner-1 study</a> reports a separate private benchmark. Only its public results appear here. The shmem run used the dataset’s question categories to select answer prompts. MeMoon reports tuning on these public suites. Token counts can cover different parts of a prompt. We omit points without a reported or estimated context size.</p>
          <p><a href="#retrieval">Local evidence coverage</a>, <a href="#reader-evidence">reader inputs</a> and <a href="#suites">the eight local suites</a> measure different stages.</p>
        </details>
      </div>
    </section>
  );
}
