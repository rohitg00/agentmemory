import Link from "next/link";
import runs from "@/public/benchmark-runs.json";
import s from "./Benchmarks.module.css";

export function Benchmarks() {
  const atm = runs.suites.find((suite) => suite.id === "atmbench")!;
  const all = atm.views.find((view) => view.id === "all")!;
  const methods = ["Scoped BM25", "Local hybrid"].map((name) => atm.rows.findIndex((row) => row.label === name));
  return (
    <section id="benchmarks" className="section" aria-labelledby="benchmarks-title">
      <div className={"wrap " + s.preview}>
        <div>
          <span className="eyebrow">Benchmarks</span>
          <h2 className="section-title" id="benchmarks-title">Where does hybrid search help?</h2>
          <p>
            Across {all.n.toLocaleString("en-US")} ATM-Bench questions, local hybrid search found more of the
            evidence needed for lists and numbers. Keyword search did better on open-ended questions.
          </p>
          <Link className="btn btn-ghost" href="/benchmarks">Explore all {runs.suites.length} benchmarks →</Link>
        </div>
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
      </div>
    </section>
  );
}
