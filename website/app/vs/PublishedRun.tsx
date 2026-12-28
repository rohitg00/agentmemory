import Link from "next/link";
import { AGENTMEMORY, getCompetitor } from "@/lib/compare";
import { hasLocalRun } from "./scores";
import { published } from "./published";
import s from "./PublishedRun.module.css";

const snapshot = "https://github.com/tenurehq/precisionMemBench/blob/61a712a1754e7d27b6dee42da32a2c214b003ece";
const cases = 77;

export function PublishedRun({ slug }: { slug?: string }) {
  const rows = published.filter((row) => !slug || row.slug === "agentmemory" || row.slug === slug);
  if (rows.length < 2) return null;

  return (
    <details className={s.run} open={!!slug && !hasLocalRun(slug)}>
      <summary>
        <strong>PrecisionMemBench</strong>
        <span>External test by Tenure · {rows.length} tools · September 2026</span>
      </summary>
      <div className={s.body}>
        <div>
          <h3>Single-turn cases passed</h3>
          <ul>
            {rows.map(({ slug: id, passed, active }) => {
              const primary = id === "agentmemory";
              const name = primary ? AGENTMEMORY.name : getCompetitor(id)!.name;
              return (
                <li key={id} data-primary={primary || undefined}>
                  <span>{primary || slug ? name : <Link href={"/vs/" + id}>{name}</Link>}</span>
                  <span className={s.track} aria-hidden="true">
                    <span style={{ width: `${100 * passed / cases}%` }} />
                  </span>
                  <span className="mono">{passed}<span> / {cases}</span></span>
                  <span className="mono">{active}<span> / 43 active</span></span>
                </li>
              );
            })}
          </ul>
        </div>
        <div className={s.notes}>
          <p>Tenure tested its own product alongside ten others. Only 43 of the 77 cases required a search for relevant memories. The full set also includes checks on structure and cases where returning nothing was correct.</p>
          {!slug && <p>In the same test, the Open Knowledge Format baseline passed 36 cases (18 active) and the vector baseline passed 11 (none active).</p>}
          <p>
            Tenure tested <a href={snapshot + "/wrappers/agentmemory/docker-compose.yml#L6-L8"}>agentmemory 0.9.29</a>.
            On a Kubernetes question it found the right memory first, but failed because it returned 17 unrelated memories too.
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
