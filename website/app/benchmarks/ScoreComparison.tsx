"use client";

import { useState, type CSSProperties } from "react";
import { answerReport, benchmarks, displayScore, type Benchmark, type Result } from "@/lib/benchmark-scores";
import answers from "@/public/longmemeval-answers.json";
import { REPO_URL } from "@/lib/site";
import s from "./ScoreComparison.module.css";

const integer = (n: number) => Math.round(n).toLocaleString("en-US");
const own = (r: Result) => r.source === answerReport;
const tokenLabel = (r: Result) => r.tokens ? (r.estimate ? "≈" : "") + integer(r.tokens) + " tokens" : "Score only";
const visible = (r: Result, peers: boolean) => peers || own(r) || r.baseline;
const views = ["Scores", "Score vs. context", "All benchmarks"] as const;
type View = typeof views[number];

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
      <p className={s.axis}>Input tokens per question · log scale</p>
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

function Overview({ peers, choose }: { peers: boolean; choose: (suite: Benchmark) => void }) {
  const names = new Set(benchmarks.flatMap(b => b.results.filter(r => visible(r, peers)).map(r => r.name)));
  return (
    <div className={s.matrix} role="region" aria-label="Published scores by benchmark" tabIndex={0}>
      <table>
        <thead><tr><th scope="col">System</th>{benchmarks.map(b => (
          <th scope="col" key={b.name}><button onClick={() => choose(b)}>{b.name} ↗</button><small>{b.metric}</small></th>
        ))}</tr></thead>
        <tbody>{Array.from(names, name => (
          <tr key={name} data-own={name === "AgentMemory"}>
            <th scope="row">{name}</th>
            {benchmarks.map(b => {
              const row = b.results.find(r => r.name === name);
              return <td key={b.name}>{row ?
                <a href={row.source}><i style={{ width: 100 * row.score + "%" }} />{displayScore(b, row.score)}</a> :
                <span aria-label="No reported score">·</span>}</td>;
            })}
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

export function ScoreComparison() {
  const [suite, setSuite] = useState(benchmarks[0]);
  const [view, setView] = useState<View>("Scores");
  const [peers, setPeers] = useState(true);
  const all = view === "All benchmarks";
  const rows = suite.results.filter(r => visible(r, peers));
  const hasOwn = suite.results.some(own);
  const hasContext = (b: Benchmark) => b.results.filter(r => r.tokens).length >= 2;
  function changeView(v: View) {
    if (v === "Score vs. context" && !hasContext(suite)) setSuite(benchmarks[0]);
    setView(v);
  }
  function select(b: Benchmark) {
    setSuite(b);
    if (all || !hasContext(b)) setView("Scores");
  }
  return (
    <section id="score-comparison" className={s.section} aria-labelledby="comparison-heading">
      <header className={s.header}>
        <h2 id="comparison-heading">Compare benchmark scores</h2>
        <div className={s.switch} role="group" aria-label="Chart view">
          {views.map(v => <button key={v} type="button" aria-pressed={view === v}
            disabled={v === "Score vs. context" && !hasContext(suite) && !all}
            onClick={() => changeView(v)}>
            {v}
          </button>)}
        </div>
      </header>
      <p className={s.intro}>Each team ran its own evaluation. Readers, judges, prompts and token budgets differ. Select a score to open its source.</p>
      <div className={s.panel}>
        <div className={s.controls}>
          <div role="group" aria-label="Published benchmark" className={s.tabs}>
            {benchmarks.map(b => <button type="button" key={b.name} aria-pressed={!all && b === suite}
              onClick={() => select(b)}>{b.name}</button>)}
          </div>
          <label><input type="checkbox" checked={peers} onChange={e => setPeers(e.target.checked)} />Show competitors</label>
        </div>
        <div className={s.body} aria-live="polite">
          {all ? <>
            <Overview peers={peers} choose={select} />
            <p className={s.note}>Read each column separately. A dot means this collection has no score for that system. The BEAM and ATM-Bench columns use a 0 to 1 scale.</p>
          </> : <>
            <div className={s.caption}>
              <strong>{suite.metric}</strong>
              <span>{hasOwn ? "AgentMemory · " + answers.correct + " of " + answers.questions + " correct" : "External results"}</span>
            </div>
            {rows.length === 0 ? <p className={s.empty}>No scores to display with competitors hidden.</p>
              : view === "Score vs. context" ? <Context suite={suite} rows={rows} /> : <Bars suite={suite} rows={rows} />}
            {hasOwn ? <div className={s.run}>
              <b>AgentMemory</b>
              <span>Claude Sonnet 5.5 · GPT-4o judge</span>
              <span>{answers.meanRetrievalMs.toFixed(2)} ms mean search</span>
              <span>{answers.meanPackingMs.toFixed(2)} ms mean packing</span>
              <a href={answerReport} download>Run data ↓</a>
            </div> : <p className={s.run}>AgentMemory has no published {suite.metric.toLowerCase()} for this run. <a href={suite.local}>See our local test ↓</a></p>}
            <p className={s.note}>{peers ? suite.note : "Only AgentMemory and reference baselines are shown."}</p>
          </>}
        </div>
        <details className={s.details}>
          <summary>Methods and sources</summary>
          <p>The <a href={REPO_URL + "/tree/" + answers.revision + "/eval/runner/qa"}>AgentMemory run</a> used the cleaned LongMemEval-S split with a custom reader. It selected excerpts from the top {answers.k} sessions for every question, including abstentions. GPT-4o graded all {answers.questions} answers.</p>
          <p>We capped the user message at {integer(answers.prompt.cap)} tokens. Using o200k_base, it averaged {integer(answers.prompt.mean)} tokens. The provider counted {integer(answers.readerPromptTokens / answers.questions)} input tokens per call. Search time excludes packing, generation and judging.</p>
          <p>Peer scores and context estimates come from <a href="https://supermemory.ai/research/">Supermemory’s research</a> and the studies linked from each score. We use <a href="https://mem0.ai/blog/the-token-efficient-memory-algorithm-now-has-temporal-reasoning">Mem0’s May update</a> for answer accuracy. Token counts can cover different parts of a prompt. We omit points without a reported or estimated context size.</p>
          <p><a href="#retrieval">Local evidence coverage</a> and <a href="#suites">the eight local suites</a> measure different tasks and are kept separate.</p>
        </details>
      </div>
    </section>
  );
}
