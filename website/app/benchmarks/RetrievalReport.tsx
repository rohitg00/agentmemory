import { REPO_URL } from "@/lib/site";
import report from "@/public/retrieval-report.json";
import s from "./RetrievalReport.module.css";

const { date, longmemeval, performance } = report;
const { totals, byType, k, maxPossible } = longmemeval;
const categories: Record<string, string> = {
  "knowledge-update": "Knowledge updates",
  "multi-session": "Multiple sessions",
  "single-session-assistant": "Single session · assistant",
  "single-session-preference": "Single session · preference",
  "single-session-user": "Single session · user",
  "temporal-reasoning": "Temporal reasoning",
};
const metrics: Record<string, string> = {
  p50Ms: "Latency p50",
  p95Ms: "Latency p95",
  cpuMsPerQuery: "CPU per search",
  writeCpuMsPer1k: "Write CPU per 1,000",
  retainedMiB: "Retained memory",
};

function Columns({ label, net = false }: { label: string; net?: boolean }) {
  return (
    <thead>
      <tr>
        <th scope="col">{label}</th>
        <th scope="col">Baseline</th>
        <th scope="col">Candidate</th>
        {net && <th scope="col">Net</th>}
      </tr>
    </thead>
  );
}

function Bar({ value, max, label }: { value: number; max: number; label: string }) {
  return (
    <td>
      {label}
      <span className={s.track} aria-hidden="true">
        <span style={{ width: (max ? 100 * value / max : 0) + "%" }} />
      </span>
    </td>
  );
}

function Coverage() {
  return (
    <>
      <h2>Complete evidence in the top {k}</h2>
      <p>
        A question counts when the first {k} results include every required source. HotpotQA searches saved articles.
        The other tests search whole sessions. LoCoMo includes the multi-hop subset.
        Net shows how many more or fewer questions the candidate covered.
      </p>
      <table className={s.coverage} aria-label="Questions with complete evidence and net change in questions">
        <Columns label="Dataset" net />
        <tbody>
          {report.coverage.map(({ label, scored, baseline, candidate }) => {
            const result = (count: number) => count + "/" + scored + " " + (100 * count / scored).toFixed(2) + "%";
            const net = candidate - baseline;
            return (
              <tr key={label}>
                <th scope="row">{label}</th>
                <Bar value={baseline} max={scored} label={result(baseline)} />
                <Bar value={candidate} max={scored} label={result(candidate)} />
                <td>{net > 0 ? "+" + net : net}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function LongMemEval() {
  return (
    <div>
      <h2 id="longmemeval-s">LongMemEval-S</h2>
      <div className={s.score}>
        <strong>{(100 * totals.candidate / totals.scored).toFixed(2)}%</strong>
        <p>The candidate found every required session in the top {k} for <b>{totals.candidate} of {totals.scored} questions</b>. The baseline covered {totals.baseline}.</p>
      </div>
      <p>We ran all {totals.scored + totals.unscorable} questions and excluded {totals.unscorable} without reference sessions. This measures keyword retrieval across whole sessions. No model generated answers.</p>
      <table aria-label="Questions with complete evidence by type">
        <Columns label={"All@" + k} />
        <tbody>
          {Object.entries(byType).filter(([, row]) => row.scored).sort(([a], [b]) => a.localeCompare(b)).map(([type, row]) => (
            <tr key={type}>
              <th scope="row">{categories[type] ?? type}</th>
              <Bar value={row.baseline} max={row.scored} label={row.baseline + "/" + row.scored} />
              <Bar value={row.candidate} max={row.scored} label={row.candidate + "/" + row.scored} />
            </tr>
          ))}
        </tbody>
      </table>
      <dl className={s.outcomes}>
        <div><dt>Both</dt><dd>{totals.both}</dd></div>
        <div><dt>Gained</dt><dd>{totals.gains}</dd></div>
        <div><dt>Lost</dt><dd>{totals.regressions}</dd></div>
        <div><dt>Neither</dt><dd>{totals.neither}</dd></div>
      </dl>
      <p className={s.note}>
        Each bar shows the fraction of questions with complete evidence. Higher is better.
        {maxPossible < totals.scored && <> The top {k} can cover at most {maxPossible} questions because some need more than {k} sessions.</>}
      </p>
    </div>
  );
}

function Workload({ workload }: { workload: "keyword" | "vector" }) {
  const { records, k } = performance.fixtures[workload];
  const count = records.toLocaleString("en-US");
  return (
    <table>
      <caption>
        {workload === "keyword" ? "Keyword search · " + count + " records" :
          "Exact vector search · " + count + " vectors × " + performance.fixtures.vector.dimensions.toLocaleString("en-US") + " dimensions"} · top {k}
      </caption>
      <Columns label="Metric" />
      <tbody>
        {performance.rows.filter(row => row.workload === workload).map(({ baseline, candidate, metric }) => {
          const unit = metric === "retainedMiB" ? " MiB" : " ms";
          const max = Math.max(baseline, candidate);
          return (
            <tr key={metric}>
              <th scope="row">{metrics[metric] ?? metric}</th>
              <Bar value={baseline} max={max} label={baseline.toPrecision(3) + unit} />
              <Bar value={candidate} max={max} label={candidate.toPrecision(3) + unit} />
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function RetrievalReport() {
  return (
    <section id="retrieval-report" className={s.report} aria-labelledby="report-title">
      <header>
        <span id="report-title" className="eyebrow">Local comparison</span>
        <time dateTime={date}>{new Date(date).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" })}</time>
        <a href={REPO_URL + "/commit/" + report.baseline}>Baseline <code>{report.baseline.slice(0, 8)}</code></a>
        <a href={REPO_URL + "/commit/" + report.candidate}>Candidate <code>{report.candidate.slice(0, 8)}</code></a>
        <a href="/retrieval-report.json" download>Download JSON <span aria-hidden="true">↓</span></a>
      </header>
      <Coverage />
      <div className={s.columns}>
        <LongMemEval />
        <div>
          <h2 id="search-performance">Search performance</h2>
          <p>These tests use synthetic data and exclude network and daemon overhead. Each row starts at zero and scales to the larger value. Lower is better.</p>
          <Workload workload="keyword" />
          <Workload workload="vector" />
          <p className={s.note}>
            Medians across {performance.rounds} paired runs on one machine ({performance.platform}, Node {performance.node}). Small timing differences can reflect run-to-run variation.
            Retained memory counts heap and array buffers after garbage collection, excluding the runtime baseline.
          </p>
        </div>
      </div>
    </section>
  );
}
