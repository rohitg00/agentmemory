"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import runs from "@/public/comparison-runs.json";
import { REPO_URL } from "@/lib/site";
import { featured, groups, hasLocalRun, hashFor, labels, limits, peers, percent, readSettings, result, type Peer, type Settings } from "./scores";
import s from "./Coverage.module.css";

const setup = {
  hybrid: "Hybrid, MiniLM", lexical: "Lexical", mem0: "Local Qdrant", supermemory: "Standalone", hindsight: "Chunks only", langgraph: "InMemoryStore",
};
const number = (n: number) => n.toLocaleString("en-US");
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
          <p>We selected a featured run for each dataset after reviewing the results. Both use all eligible questions and the same 1,200-token limit. LoCoMo uses hybrid search and each tool’s original order. HotpotQA uses lexical search for AgentMemory and reranks all tools with BGE.</p>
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
            The optional reranker combines each result’s original rank with its <a href={runs.ranker}>BGE similarity rank</a> using reciprocal rank fusion (k = 60). This experiment runs outside the products. LangGraph already orders these results by BGE similarity.</p>
        </div>
      </div>
    </details>
  );
}

export function Coverage({ peer }: { peer?: Peer }) {
  const [dataset, setDataset] = useState<Settings["dataset"]>("locomo");
  const [views, setViews] = useState<Record<Settings["dataset"], Settings>>(featured);
  const settings = views[dataset];
  function select(next: Settings) {
    setDataset(next.dataset);
    setViews((prev) => ({ ...prev, [next.dataset]: next }));
  }
  useEffect(() => {
    function sync() {
      const next = readSettings(location.hash);
      if (next) {
        select(next);
        const chart = document.getElementById("coverage");
        if (chart && (chart.getBoundingClientRect().bottom < 72 || chart.getBoundingClientRect().top >= window.innerHeight)) chart.scrollIntoView();
      } else if (!location.hash) {
        setViews(featured);
        setDataset("locomo");
      }
    }
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  const change = (update: Partial<Settings>) => {
    const next = { ...settings, ...update, peer: peer ?? update.peer ?? settings.peer };
    select(next);
    history.replaceState(history.state, "", "#" + hashFor(next));
  };
  const { group, rank, limit, order } = settings;
  const preset = featured[dataset];
  const isFeatured = group === preset.group && limit === preset.limit && rank === preset.rank && order === preset.order;
  const values = result(settings, peer);
  const { data, n, ranked, scores } = values;
  const reranked = order === "reranked";
  return (
    <section id="coverage" className={s.comparison} aria-label="Local retrieval benchmarks">
      <div className={s.toolbar}>
        <div className={s.datasets} role="group" aria-label="Dataset">
          {datasets.map((id) => (
            <button key={id} type="button" aria-pressed={dataset === id} onClick={() => change({ ...views[id], peer: settings.peer })}>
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
          <div className={s.run}>
            {isFeatured
              ? <strong>Featured run</strong>
              : <button type="button" onClick={() => change({ ...preset, peer: settings.peer })}>Restore featured run</button>}
            <span>{rank === "hybrid" ? "Hybrid" : "Lexical"} · {reranked ? "Experimental BGE reranking for all tools" : "Original rankings"}</span>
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
                  <span className={s.label}>
                    {!peer && hasLocalRun(key) ? <Link href={"/vs/" + key + "#" + hashFor({ ...settings, peer: key })}>{labels[key]}</Link> : labels[key]}
                    <small>{setup[key]}</small>
                  </span>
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
          <p className={s.disclaimer}>We measured local retrieval without generating answers.</p>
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
