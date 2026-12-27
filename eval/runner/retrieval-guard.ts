import type { Question } from "./types.js";

// The pinned file fixes the order within each category. Give the two largest
// categories one extra question each so all 50 have scorable source evidence.
const quotas = new Map([
  ["knowledge-update", 8], ["multi-session", 9], ["single-session-assistant", 8],
  ["single-session-preference", 8], ["single-session-user", 8], ["temporal-reasoning", 9],
]);

export function longMemEvalSmoke(questions: Question[]): Question[] {
  return Array.from(quotas, ([type, count]) => {
    const sample = questions.filter(q => q.type === type && q.goldSessionIds.length).slice(0, count);
    if (sample.length !== count) throw new Error("Incomplete LongMemEval-S sample for " + type);
    return sample;
  }).flat();
}

type Counts = { scored: number; baseline: number; candidate: number; gains: number; regressions: number };

// Exact two-sided McNemar test on discordant pairs. At most 500 LongMemEval-S questions.
function pairedP({ gains, regressions }: Counts): number {
  const n = gains + regressions;
  let term = 2 ** -n;
  let tail = term;
  for (let i = 1; i <= Math.min(gains, regressions); i++) {
    term *= (n - i + 1) / i;
    tail += term;
  }
  return Math.min(1, 2 * tail);
}

export function longMemEvalTable(byType: Record<string, Counts>): string {
  const groups = Object.entries(byType).filter(([, row]) => row.scored > 0);
  const lines = [
    "## LongMemEval-S by question type",
    "",
    "All gold sources in the first five results. Exact two-sided McNemar p-values use a Bonferroni correction across the scored categories.",
    "",
    "| Type | Scored | Baseline | Candidate | Gained | Lost | Adjusted p |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [type, row] of groups) {
    const adjusted = Math.min(1, pairedP(row) * groups.length);
    lines.push("| " + [type, row.scored, row.baseline, row.candidate, row.gains, row.regressions,
      adjusted.toPrecision(3)].join(" | ") + " |");
  }
  return lines.join("\n") + "\n";
}
