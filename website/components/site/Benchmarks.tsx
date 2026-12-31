import Link from "next/link";
import { firsts, questions, reportPath, retrieval, total } from "@/lib/retrieval";
import { EvidenceTable } from "./EvidenceTable";
import study from "@/public/multi-hop-evidence.json";
import runs from "@/public/benchmark-runs.json";
import s from "./Benchmarks.module.css";

export function Benchmarks() {
  const coverage = study.primary.budgets.find((b) => b.tokens === study.readerTokens)!;
  const atm = runs.suites.find((suite) => suite.id === "atmbench")!;
  const methods = ["Scoped BM25", "Local hybrid", "Calendar"].map((name) => atm.rows.findIndex((row) => row.label === name));
  return (
    <section id="benchmarks" className="section" aria-labelledby="benchmarks-title">
      <div className="wrap">
        <div className={s.preview}>
          <div className={s.intro}>
            <span className="eyebrow">Local retrieval benchmarks</span>
            <div className={s.record}>
              <strong>{firsts}<span>/</span>{total}</strong>
              <span>first-place finishes<br />across {questions} questions</span>
            </div>
            <h2 className="section-title" id="benchmarks-title">First on HotpotQA and LoCoMo in local tests.</h2>
            <p>We checked how often each system found every supporting sentence or conversation turn. We scored two datasets at three cutoffs without generating answers.</p>
            <div className={s.links}>
              <Link className="btn btn-solid" href="/benchmarks#retrieval">All six results <span aria-hidden="true">→</span></Link>
              <a href={reportPath} download>Download JSON <span aria-hidden="true">↓</span></a>
            </div>
          </div>
          <div>
            <EvidenceTable />
            <p className={s.note}>
              We compared the {retrieval.version} candidate with five archived local runs on development samples. We kept the original result order.
              {" "}<Link href="/vs#coverage">Earlier runs ↗</Link>
            </p>
          </div>
        </div>
        <div className={s.explore}>
          <Link href="/research/retrieval-budgets" className={s.study}>
            <span>
              <b>What do 800 extra tokens buy?</b>
              Our HotpotQA lead fell from 30 questions to one. See what changed as each system got more room.
            </span>
            <span aria-hidden="true">→</span>
          </Link>
          <div>
            <Link className={s.suites} href="/benchmarks#multi-hop">
              Multi-hop retrieval study · {100 * coverage.after / study.primary.n}% coverage at {coverage.tokens} tokens <span aria-hidden="true">→</span>
            </Link>
            <Link className={s.suites} href="/benchmarks#suites">Explore all {runs.suites.length} benchmark suites <span aria-hidden="true">→</span></Link>
            <details className={s.more}>
              <summary>Compare search methods on ATM-Bench</summary>
              <table className={s.comparison}>
                <caption>ATM-Bench · Recall@10 · Local development builds</caption>
                <thead>
                  <tr><th scope="col">Question type</th>{methods.map(index => <th scope="col" key={index}>{atm.rows[index].label}</th>)}</tr>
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
      </div>
    </section>
  );
}
