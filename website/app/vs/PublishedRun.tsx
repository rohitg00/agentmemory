import s from "./PublishedRun.module.css";

const snapshot = "https://github.com/tenurehq/precisionMemBench/blob/61a712a1754e7d27b6dee42da32a2c214b003ece";
const cases = 77;
const results = [
  { slug: "tenure", name: "Tenure", passed: 77 },
  { slug: "supermemory", name: "Supermemory", passed: 15 },
  { slug: "hindsight", name: "Hindsight", passed: 11 },
  { slug: "agentmemory", name: "agentmemory", passed: 9 },
  { slug: "cognee", name: "Cognee", passed: 9 },
  { slug: "mem0", name: "Mem0", passed: 9 },
  { slug: "zep", name: "Zep", passed: 9 },
];

export function PublishedRun({ slug }: { slug?: string }) {
  const rows = results.filter((row) => !slug || row.slug === "agentmemory" || row.slug === slug);
  if (rows.length < 2) return null;

  return (
    <details className={s.run} open={slug === "zep" || slug === "cognee"}>
      <summary>
        <strong>PrecisionMemBench</strong>
        <span>External test by Tenure · September 2026</span>
      </summary>
      <div className={s.body}>
        <div>
          <h3>Single-turn cases passed</h3>
          <ul>
            {rows.map(({ name, slug, passed }) => (
              <li key={slug} data-primary={slug === "agentmemory" || undefined}>
                <span>{name}</span>
                <span className={s.track} aria-hidden="true">
                  <span style={{ width: `${100 * passed / cases}%` }} />
                </span>
                <span className="mono">{passed}<span> / {cases}</span></span>
              </li>
            ))}
          </ul>
        </div>
        <div className={s.notes}>
          <p>
            Tenure tested <a href={snapshot + "/wrappers/agentmemory/docker-compose.yml#L6-L8"}>agentmemory 0.9.29</a>.
            A search could fail even when it found the right memory if it also returned unrelated results.
          </p>
          <p>
            On a question about a Kubernetes deployment, agentmemory returned the right memory first,
            followed by 17 extra memories.
          </p>
          <div className={s.sources}>
            <a href={snapshot + "/README.md#single-turn-results"}>Full results <span aria-hidden="true">↗</span></a>
            <a href={snapshot + "/test-results/baseline/retrieval-report-agentmemory.json#L185-L238"}>
              Kubernetes example <span aria-hidden="true">↗</span>
            </a>
          </div>
        </div>
      </div>
    </details>
  );
}
