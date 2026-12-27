import { jsonLdScript } from "@/lib/jsonld";
import { REPO_URL, SITE_URL } from "@/lib/site";
import { comparisonSummary, coveragePercent, limits, reportPath, retrieval, studyPath } from "@/lib/retrieval";
import s from "./Retrieval.module.css";

const headings = { five: "Top 5", short: "400", long: "1,200" };

export function Retrieval({ peer }: { peer?: string }) {
  return (
    <section id="retrieval" className={s.panel} aria-labelledby="retrieval-head">
      <div className={s.head}>
        <h2 id="retrieval-head">{peer ? `AgentMemory led ${peer} at all three cutoffs` : "Evidence coverage by system"}</h2>
        <div className={s.actions}>
          <label><input type="checkbox" aria-controls="retrieval-tables" /> Show counts</label>
          <a href={reportPath} download>Download JSON <span aria-hidden="true">↓</span></a>
        </div>
      </div>
      <p>Each score counts questions with every supporting sentence or turn in the first five results, 400 tokens or 1,200 tokens. We compared the AgentMemory {retrieval.version} candidate with archived local runs.</p>
      <div className={s.tables} id="retrieval-tables">
        {retrieval.datasets.map(({ name, n, rows }) => (
          <table key={name}>
            <caption>{name} <span>{n.toLocaleString("en-US")} questions</span></caption>
            <thead>
              <tr>
                <th scope="col">Tool</th>
                {limits.map(key => (
                  <th key={key} scope="col">{headings[key]}{key !== "five" && <span> tokens</span>}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.filter(row => !peer || row.tool === "AgentMemory" || row.tool === peer).map(row => (
                <tr key={row.tool}>
                  <th scope="row">{row.tool}</th>
                  {limits.map(key => (
                    <td key={key}>
                      <span className={s.percent}>{coveragePercent(row[key], n)}</span>
                      <span className={s.count}>{row[key].toLocaleString("en-US")}<span className="sr-only"> of {n}</span></span>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      </div>
      <footer>
        <p>15 Dec 2026 · We kept the original result order on two development samples and used <a href="/comparison-runs.json">peer results from 12 Dec</a>.
          {" "}These scores measure retrieval only. {(!peer || peer === "Mem0") && "At 1,200 tokens on HotpotQA, AgentMemory led Mem0 by one question."}</p>
        <a href={REPO_URL + "/blob/main" + studyPath}>Method and limitations <span aria-hidden="true">↗</span></a>
      </footer>
    </section>
  );
}

export function RetrievalDataset() {
  const dataset = {
    "@context": "https://schema.org",
    "@type": "Dataset",
    name: retrieval.title,
    description: comparisonSummary + " " + retrieval.scope,
    url: SITE_URL + "/benchmarks#retrieval",
    creator: { "@type": "Organization", name: "AgentMemory", url: SITE_URL },
    dateCreated: retrieval.date,
    version: retrieval.candidate,
    variableMeasured: "Evidence coverage",
    measurementTechnique: retrieval.metric,
    distribution: {
      "@type": "DataDownload",
      encodingFormat: "application/json",
      contentUrl: SITE_URL + reportPath,
    },
  };
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(dataset) }} />;
}
