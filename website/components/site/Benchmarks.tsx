import Link from "next/link";
import { featured, hashFor, labels, percent, result } from "@/app/vs/scores";
import study from "@/public/multi-hop-evidence.json";
import runs from "@/public/benchmark-runs.json";
import s from "./Benchmarks.module.css";

export function Benchmarks() {
  const coverage = study.primary.budgets.find((b) => b.tokens === study.readerTokens)!;
  const atm = runs.suites.find((suite) => suite.id === "atmbench")!;
  const runsByDataset = [featured.locomo, featured.hotpot].map((run) => ({ ...result(run), hash: hashFor(run) }));
  const [locomo, hotpot] = runsByDataset;
  const number = (n: number) => n.toLocaleString("en-US");
  const methods = ["Scoped BM25", "Local hybrid"].map((name) => atm.rows.findIndex((row) => row.label === name));
  return (
    <section id="benchmarks" className="section" aria-labelledby="benchmarks-title">
      <div className={"wrap " + s.preview}>
        <div>
          <span className="eyebrow">Benchmarks</span>
          <h2 className="section-title" id="benchmarks-title">How much can your agent recall?</h2>
          <p>
            On LoCoMo, AgentMemory found every required conversation turn for {number(locomo.scores[locomo.rank].hits)} of {number(locomo.n)} questions.
            {locomo.net > 0 && ` That’s ${locomo.net} more than ${labels[locomo.other]} at the same token limit.`}
          </p>
          <div className={s.links}>
            <Link className="btn btn-ghost" href="/vs">Compare tools <span aria-hidden="true">→</span></Link>
            <Link href="/benchmarks#suites">All {runs.suites.length} benchmarks <span aria-hidden="true">→</span></Link>
          </div>
          <Link href="/benchmarks#multi-hop" className={s.study}>
            <strong>{100 * coverage.after / study.primary.n}%</strong>
            <span>
              <b>HotpotQA · {coverage.tokens} tokens</b>
              Complete evidence for {coverage.after} of {study.primary.n} questions. Compare local models and API costs.
            </span>
            <span aria-hidden="true">→</span>
          </Link>
        </div>
        <div>
          <table className={`${s.comparison} ${s.featured}`}>
            <caption>Local evidence coverage · 1,200 tokens</caption>
            <thead>
              <tr>
                <th scope="col">Tool</th>
                {runsByDataset.map(({ data, hash }) => (
                  <th scope="col" key={data.name}>
                    <Link href={"/vs#" + hash}>{data.name} <span aria-hidden="true">↗</span></Link>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {locomo.ranked.map((key) => (
                <tr key={key}>
                  <th scope="row">{labels[key]}</th>
                  {runsByDataset.map(({ data, scores, n, rank, ranked }) => {
                    const method = key === locomo.rank ? rank : key;
                    return <td key={data.name} data-best={scores[method].hits === scores[ranked[0]].hits || undefined}>
                      {percent(scores[method].hits, n)}
                    </td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className={s.note}>
            We selected two runs. On LoCoMo, AgentMemory used hybrid search and each tool kept its own ranking. On {hotpot.n} HotpotQA questions, AgentMemory used lexical search and we applied experimental BGE reranking to every tool.
          </p>
          <details className={s.more}>
            <summary>Compare search methods on ATM-Bench</summary>
            <table className={s.comparison}>
              <caption>ATM-Bench · Recall@10 · Local development builds</caption>
              <thead>
                <tr><th scope="col">Question type</th><th scope="col">Scoped BM25</th><th scope="col">Local hybrid</th></tr>
              </thead>
              <tbody>
                {atm.views.filter((view) => view.id !== "hard").map((view) => (
                  <tr key={view.id}>
                    <th scope="row">
                      <Link href={"/benchmarks#atmbench/" + view.id}>{view.label} <span aria-hidden="true">↗</span></Link>
                    </th>
                    {methods.map((index) => (
                      <td key={index} data-best={view.values[index] === Math.max(...view.values) || undefined}>
                        {(view.values[index] * 100).toFixed(2) + "%"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </div>
      </div>
    </section>
  );
}
