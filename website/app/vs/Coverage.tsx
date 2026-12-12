"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import runs from "@/public/comparison-runs.json";
import { REPO_URL } from "@/lib/site";
import { groups, initial, labels, limits, peers, readSettings, result, type Peer, type Settings } from "./scores";
import s from "./Coverage.module.css";

const setup = {
  hybrid: "Hybrid, MiniLM", lexical: "Lexical", mem0: "Local Qdrant", supermemory: "Standalone", hindsight: "Chunks only",
};
const number = (n: number) => n.toLocaleString("en-US");
const percent = (n: number, total: number) => (n / total * 100).toFixed(2) + "%";
const cutoffs = Object.keys(limits) as Settings["limit"][];
const datasets = Object.keys(runs.datasets) as Settings["dataset"][];

function QuestionMap({ overlap, n }: Pick<ReturnType<typeof result>, "overlap" | "n">) {
  const cols = Math.ceil(Math.sqrt(n * 3.6));
  let position = 0;
  return (
    <svg className={s.map} viewBox={`0 0 ${cols} ${Math.ceil(n / cols)}`} aria-hidden="true">
      {overlap.map(({ name, count }, i) => {
        // One dash per question. End each run at the edge of the grid.
        let path = "";
        for (let left = count; left > 0;) {
          const x = position % cols;
          const width = Math.min(cols - x, left);
          path += `M${x} ${Math.floor(position / cols) + .5}h${width}`;
          left -= width;
          position += width;
        }
        return <path key={name} data-key={i} d={path} stroke="currentColor" strokeWidth=".76" strokeDasharray=".76 .24" />;
      })}
    </svg>
  );
}

function Breakdown({ values, pair, change, viewHash }: {
  viewHash: string;
  values: ReturnType<typeof result>;
  pair?: Peer;
  change: (update: Partial<Settings>) => void;
}) {
  const { n, other, exclusive, net, overlap } = values;
  const rival = labels[other];
  const gap = Math.abs(net);
  return (
    <section className={s.breakdown} aria-labelledby="overlap-title">
      <h3 id="overlap-title">Question overlap<span>Each square is one question.</span></h3>
      {!pair && (
        <div className={s.peers} role="group" aria-label="Compare overlap with AgentMemory">
          {peers.map((peer) => (
            <button key={peer} type="button" aria-pressed={peer === other} onClick={() => change({ peer })}>
              {labels[peer]}
            </button>
          ))}
        </div>
      )}
      <QuestionMap {...values} />
      <dl className={s.key}>
        {overlap.map(({ name, count }, i) => (
          <div key={name}><dt><i data-key={i} />{name}</dt><dd>{number(count)}</dd></div>
        ))}
      </dl>
      <p className={s.takeaway} aria-live="polite">
        {gap === 0 ? "The two tools tied." :
          <>{net > 0 ? "AgentMemory" : rival} covered <strong>{number(gap)} more {gap === 1 ? "question" : "questions"}</strong> than {net > 0 ? rival : "AgentMemory"}.</>}
        {" "}{exclusive === 0 ? "They covered exactly the same questions." :
          <>On {number(exclusive)} of {number(n)} questions, only one found all the evidence.</>}
      </p>
      {!pair && <Link href={"/vs/" + other + "#" + viewHash} className={s.link}>AgentMemory vs {rival} <span aria-hidden="true">→</span></Link>}
    </section>
  );
}

function Method({ dataset, peer }: { dataset: Settings["dataset"]; peer?: Peer }) {
  const data = runs.datasets[dataset];
  const systems: (keyof typeof runs.systems)[] = ["hybrid", "lexical", ...(peer ? [peer] : [...peers, "sqlite" as const])];
  return (
    <details className={s.method}>
      <summary>How we ran the comparison</summary>
      <div className={s.notes}>
        <div>
          <h3>What counts as a hit</h3>
          <p>{data.sample}</p>
          <p>{runs.provenance}</p>
          <p>We joined up to 100 results with line breaks, then kept the selected number of tokens or results.
            A hit requires the full text of every cited {dataset === "locomo" ? "turn" : "sentence"} after we normalize whitespace.
            Repeated text can match more than one source. Empty results count as misses.</p>
          <p>{dataset === "locomo"
            ? <>Our <Link href="/benchmarks#locomo/all">session benchmark</Link> accepts three more questions with valid sessions but missing turns. Development used these conversations, so small leads may not hold on new data.</>
            : <>The sample includes both sets of 100 questions in order. Some questions informed development. Each tool searched the same passages within a question, without a full Wikipedia index.</>}</p>
          <p><a href={data.source}>Dataset ↗</a> · <a href={REPO_URL + "/commit/" + runs.revision}>AgentMemory build {runs.revision.slice(0, 8)} ↗</a> · <a href="/comparison-runs.json" download>Aggregate JSON</a></p>
        </div>
        <div>
          <h3>Local configurations</h3>
          <ul>{systems.map((id) => <li key={id}>{runs.systems[id]}.</li>)}</ul>
          <p>Other memory tools use local BGE embeddings. We used the same Qwen3 tokenizer to count tokens for every tool.
            The optional reranker combines each result’s original rank with its <a href={runs.ranker}>BGE similarity rank</a> using reciprocal rank fusion (k = 60). This experiment runs outside the products.</p>
        </div>
      </div>
    </details>
  );
}

export function Coverage({ peer }: { peer?: Peer }) {
  const [settings, setSettings] = useState(initial);
  useEffect(() => {
    function sync() {
      const next = readSettings(location.hash);
      if (next) {
        setSettings(next);
        const chart = document.getElementById("coverage");
        if (chart && chart.getBoundingClientRect().bottom < 72) chart.scrollIntoView();
      }
      else if (!location.hash) setSettings(initial);
    }
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  const hashFor = ({ dataset, group, limit, rank, order, peer: other }: Settings) =>
    [dataset, group, limit, rank, order, peer ?? other].join("/");
  const change = (update: Partial<Settings>) => {
    const next = { ...settings, ...update };
    setSettings(next);
    history.replaceState(history.state, "", "#" + hashFor(next));
  };
  const { dataset, group, rank, limit, order } = settings;
  const values = result(settings, peer);
  const { data, n, ranked, scores } = values;
  const reranked = order === "reranked";
  return (
    <section id="coverage" className={s.comparison} aria-label="Local retrieval benchmarks">
      <div className={s.toolbar}>
        <div className={s.datasets} role="group" aria-label="Dataset">
          {datasets.map((id) => (
            <button key={id} type="button" aria-pressed={dataset === id} onClick={() => change({ dataset: id, group: "all" })}>
              <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
                {id === "locomo" ? <path d="M3 3h14v11H9l-5 3v-3H3ZM6 7h8M6 10h5" /> :
                  <path d="M6 2h11v13H6ZM3 6v12h11M9 6h5M9 9h5M9 12h3" />}
              </svg>
              {runs.datasets[id].name}
            </button>
          ))}
        </div>
        <div className={s.actions}>
          <a href={peer ? "#feature-comparison" : "#features"}>Features <span aria-hidden="true">↓</span></a>
          <a href="/comparison-runs.json" download aria-label="Download local comparison results as JSON">
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="M8 1v9M4 6l4 4 4-4M2 10v4h12v-4"/></svg>
            <span>Download JSON</span>
          </a>
        </div>
      </div>
      <div className={s.body}>
        <div className={s.leaderboard}>
          <div className={s.top}>
            <h2>Evidence coverage</h2>
            <div className={s.limits} role="group" aria-label="Evidence budget">
              {cutoffs.map((id) => (
                <button key={id} type="button" aria-pressed={limit === id} onClick={() => change({ limit: id })}>{limits[id]}</button>
              ))}
            </div>
          </div>
          <p className={s.caption}>Questions with every required {dataset === "locomo" ? "conversation turn" : "supporting sentence"} in the first {limits[limit].replace("First ", "")}.</p>
          <div className={s.groups} role="group" aria-label="Question type">
            {data.views.map(({ id }) => (
              <button key={id} type="button" aria-pressed={group === id} aria-label={groups[id]} onClick={() => change({ group: id })}>
                {id === "all" ? <>All<span> questions</span></> : id === "open-domain" ? <>Open<span>-domain</span></> : groups[id]}
              </button>
            ))}
          </div>
          <div className={s.rows} aria-live="polite" aria-atomic="true">
            <span className="sr-only">{data.name}, {groups[group]}, {limits[limit]}, {reranked ? "shared reranking" : "original order"}</span>
            {ranked.map((key) => {
              const hits = scores[key].hits;
              const value = percent(hits, n);
              return (
                <div key={key} className={s.row} data-primary={key === rank || undefined}>
                  <span className={s.label}>{labels[key]}<small>{setup[key]}</small></span>
                  <div className={s.track} aria-hidden="true"><i style={{ transform: `scaleX(${hits / n})` }} /></div>
                  <strong>{value}</strong>
                  <span className={s.total}>{number(hits)} / {number(n)}</span>
                </div>
              );
            })}
            {!peer && <div className={s.reference}>SQLite FTS5 baseline <strong>{percent(scores.sqlite.hits, n)}</strong>
              <span>{number(scores.sqlite.hits)} / {number(n)}</span></div>}
          </div>
          <div className={s.options}>
            <div className={s.mode} role="group" aria-label="AgentMemory ranking">
              AgentMemory
              {(["hybrid", "lexical"] as const).map((key) => (
                <button key={key} type="button" aria-pressed={rank === key} onClick={() => change({ rank: key })}>
                  {key === "hybrid" ? "Hybrid" : "Lexical"}
                </button>
              ))}
            </div>
            <label><input type="checkbox" checked={reranked} onChange={() => change({ order: reranked ? "original" : "reranked" })} /> Rerank all with BGE</label>
          </div>
          <p className={s.disclaimer}>
            {reranked ? "Experimental reranking of every tool’s results." : "Local search with each tool’s own ranking."}
            {" "}No answers were generated.
          </p>
        </div>
        <Breakdown values={values} pair={peer} change={change} viewHash={hashFor(settings)} />
      </div>
      <div className={s.foot}>
        <span>Local development build · <time dateTime={runs.date}>{new Date(runs.date).toLocaleDateString("en-GB", {timeZone: "UTC", day: "numeric", month: "short", year: "numeric"})}</time></span>
        <Method dataset={dataset} peer={peer} />
      </div>
    </section>
  );
}
