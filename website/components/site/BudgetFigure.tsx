import { hotpot } from "@/lib/retrieval";
import s from "./BudgetFigure.module.css";

const columns = 25;
const budgets = ["short", "long"] as const;

function squares(count: number) {
  return Array.from({ length: Math.ceil(count / columns) }, (_, row) => {
    const cells = Math.min(columns, count - row * columns);
    return `M0 ${2 + row * 5}h${cells * 5}`;
  }).join("");
}

function Grid({ count }: { count: number }) {
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${columns * 5} ${Math.ceil(hotpot.n / columns) * 5}`}
      fill="none" strokeWidth="4" strokeDasharray="4 1">
      <path stroke="var(--line-2)" d={squares(hotpot.n)} />
      <path stroke="currentColor" d={squares(count)} />
    </svg>
  );
}

export function BudgetFigure() {
  return (
    <figure className={s.figure}>
      <figcaption>HotpotQA <span>One square per question</span></figcaption>
      <table>
        <thead>
          <tr>
            <th scope="col">Complete evidence</th>
            <th scope="col">400 tokens</th>
            <th scope="col">1,200 tokens</th>
          </tr>
        </thead>
        <tbody>
          {(["hits", "runnerUp"] as const).map(metric => (
            <tr key={metric}>
              <th scope="row">{metric === "hits" ? "AgentMemory" : "Best archived run"}</th>
              {budgets.map(key => (
                <td key={key}>
                  <Grid count={hotpot[key][metric]} />
                  {hotpot[key][metric]} / {hotpot.n}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
