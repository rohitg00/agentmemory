import Link from "next/link";
import { coveragePercent, retrieval } from "@/lib/retrieval";
import study from "@/public/multi-hop-evidence.json";
import runs from "@/public/benchmark-runs.json";
import s from "./Benchmarks.module.css";

export function Benchmarks() {
  const coverage = study.primary.budgets.find((b) => b.tokens === study.readerTokens)!;
  const atm = runs.suites.find((suite) => suite.id === "atmbench")!;
  const [hotpot, locomo] = retrieval.datasets;
  const extra = (data: typeof hotpot) => data.rows[0].short - data.rows.find(row => row.tool === "Mem0")!.short;
  const methods = ["Scoped BM25", "Local hybrid"].map((name) => atm.rows.findIndex((row) => row.label === name));
  return (
    <section id="benchmarks" className="section" aria-labelledby="benchmarks-title">
      <div className={"wrap " + s.preview}>
        <div>
          <span className="eyebrow">Benchmarks</span>
          <h2 className="section-title" id="benchmarks-title">First on HotpotQA and LoCoMo in local tests.</h2>
          <p>
            With 400 tokens, AgentMemory retrieved all the evidence for {extra(hotpot)} more HotpotQA questions
            and {extra(locomo)} more LoCoMo questions than Mem0’s archived local run.
          </p>
          <div className={s.links}>
            <Link className="btn btn-ghost" href="/benchmarks#retrieval">See all six comparisons <span aria-hidden="true">→</span></Link>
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
            <caption>Evidence coverage · First 400 tokens</caption>
            <thead>
              <tr>
                <th scope="col">Tool</th>
                {retrieval.datasets.map(data => <th scope="col" key={data.name}>{data.name}</th>)}
              </tr>
            </thead>
            <tbody>
              {hotpot.rows.map(row => (
                <tr key={row.tool}>
                  <th scope="row">{row.tool}</th>
                  {retrieval.datasets.map(data => (
                    <td key={data.name} data-best={row.tool === "AgentMemory" || undefined}>
                      {coveragePercent(data.rows.find(score => score.tool === row.tool)!.short, data.n)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className={s.note}>
            We tested the 0.9.37 candidate and 0.9.36 on the same samples. Other tools use archived local runs from 12 Dec 2026.
            {" "}<Link href="/vs#coverage">Explore the earlier runs and reranking options ↗</Link>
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
