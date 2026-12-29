import { REPO_URL } from "@/lib/site";
import runs from "@/public/benchmark-runs.json";
import report from "@/public/retrieval-report.json";
import { TrajectoryReport } from "./TrajectoryReport";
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
      <h2>All sources in the top {k}</h2>
      <p>
        A hit requires all supporting articles for HotpotQA and all supporting sessions for the other tests.
        LoCoMo includes its multi-hop subset. Net shows the change in questions covered.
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
      <h2 id="longmemeval-s">LongMemEval-S retrieval</h2>
      <div className={s.score}>
        <strong>{(100 * totals.candidate / totals.scored).toFixed(2)}%</strong>
        <p>The top {k} contained every required session for <b>{totals.candidate} of {totals.scored} questions</b>, compared with {totals.baseline} at baseline.</p>
      </div>
      <p>Keyword search ran on all {totals.scored + totals.unscorable} questions. We excluded {totals.unscorable} without reference sessions. No model generated answers.</p>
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
      {maxPossible < totals.scored && (
        <p className={s.note}>At most {maxPossible} questions can have complete evidence in the top {k}. The rest need more than {k} sessions.</p>
      )}
    </div>
  );
}

function readerName(reader: string) {
  if (reader === "timeline-v1") return "Timeline";
  return reader === "locomo-compact-bge-dated-v1" ? "Dated excerpts + BGE" : "Compact + BGE";
}

function ReaderEvidence() {
  const { longMemEvalDepth, variants } = runs.readerEvidence;
  const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
  const duration = (ms: number) => ms < 60000 ? (ms / 1000).toFixed(1) + " s" : (ms / 60000).toFixed(1) + " min";
  const rows = [
    { bench: "LongMemEval-S", packing: report.packing },
    { bench: "LoCoMo", packing: report.locomoPacking },
  ].flatMap(({ bench, packing }) => {
    const { compact, sessionOrder } = packing;
    const standard = {
      bench, name: "Compact", inputTokens: compact.inputTokens, scorable: compact.coverage.questions,
      complete: compact.coverage.complete, sessionOrder: sessionOrder.coverage.complete,
    };
    const extras = variants.filter(v => v.bench === bench).map(v => ({
      ...v, name: readerName(v.reader),
    }));
    return [standard, ...extras];
  });

  return (
    <div className={s.columns} id="reader-evidence">
      <div>
        <h2>Coverage by search depth</h2>
        <p>We checked the same ranked sessions at each depth for {totals.scored} LongMemEval-S questions. Each session counts once.</p>
        <table aria-label="LongMemEval-S questions with any or all required sessions">
          <thead><tr>
            <th scope="col">Results</th>
            <th scope="col">Any source</th>
            <th scope="col">All sources</th>
          </tr></thead>
          <tbody>
            {longMemEvalDepth.map(({ k, any, all }) => (
              <tr key={k}>
                <th scope="row">Top {k}</th>
                <Bar value={any} max={totals.scored} label={fmt(any)} />
                <Bar value={all} max={totals.scored} label={fmt(all)} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <h2>Coverage in the prompt</h2>
        <p>A hit requires every marked turn to fit in full. Both columns use the same sessions and token limit per row.</p>
        <table aria-label="Questions with every marked turn in the reader prompt">
          <thead><tr>
            <th scope="col">Reader input</th>
            <th scope="col">Session order</th>
            <th scope="col">Selected</th>
          </tr></thead>
          <tbody>
            {rows.map(({ bench, name, inputTokens, scorable, complete, sessionOrder }) => (
              <tr key={bench + name}>
                <th scope="row">{bench}<small>{name} · {fmt(inputTokens.mean)} tokens</small></th>
                <Bar value={sessionOrder} max={scorable} label={fmt(sessionOrder) + "/" + fmt(scorable)} />
                <Bar value={complete} max={scorable} label={fmt(complete) + "/" + fmt(scorable)} />
              </tr>
            ))}
          </tbody>
        </table>
        <p className={s.note}>Tokens are averages per full user message. These <a href="/benchmark-runs.json">input checks</a> precede <a href="#longmemeval-answers">answer grading</a>.</p>
        <details className={s.setup}>
          <summary>Input limits and embedding costs</summary>
          <p>Compact uses up to 30 sessions. Timeline can use all sessions. We ran BGE setup once before timing searches. CPU time sums work across cores.</p>
          {variants.map(({ bench, reader, k, cap, revision, embeddingPreparation: prep }) => (
            <p key={reader}>
              <b>{bench} · {readerName(reader)}</b> · <a href={REPO_URL + "/commit/" + revision}><code>{revision.slice(0, 8)}</code></a>
              <br />Up to {k} sessions and {fmt(cap)} tokens.
              {prep && <> Local encoding of {fmt(prep.texts)} texts took {duration(prep.latencyMs)} ({duration(prep.cpuMs)} CPU).</>}
            </p>
          ))}
        </details>
      </div>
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
          <p>Lower is better. Each row spans zero to its larger value. Synthetic workloads exclude network and daemon overhead.</p>
          <Workload workload="keyword" />
          <Workload workload="vector" />
          <p className={s.note}>
            Medians from {performance.rounds} paired runs on one machine ({performance.platform}, Node {performance.node}). Small differences may reflect timing noise.
            Retained memory counts heap and array buffers after garbage collection, minus the runtime baseline.
          </p>
        </div>
      </div>
      <ReaderEvidence />
      <TrajectoryReport data={runs.trajectoryEvidence} />
    </section>
  );
}
