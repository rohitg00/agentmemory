import report from "@/public/retrieval-0.9.37.json";

export const retrieval = report;
export const reportPath = "/retrieval-0.9.37.json";
export const studyPath = "/docs/benchmarks/2026-12-15-retrieval.md";
export const limits = ["five", "short", "long"] as const;
export const coveragePercent = (hits: number, n: number) => Number((100 * hits / n).toFixed(2)) + "%";

export type Cutoff = typeof limits[number];

export const results = report.datasets.map(({ name, n, rows }) => {
  const candidate = rows.find(row => row.tool === "AgentMemory")!;
  const peers = rows.filter(row => row.archived);
  function score(key: Cutoff) {
    const runnerUp = Math.max(...peers.map(row => row[key]));
    return { hits: candidate[key], runnerUp, lead: candidate[key] - runnerUp };
  }
  return { name, n, five: score("five"), short: score("short"), long: score("long") };
});

export const hotpot = results.find(dataset => dataset.name === "HotpotQA")!;
const comparisons = results.flatMap(dataset => limits.map(key => dataset[key]));
export const firsts = comparisons.filter(score => score.lead > 0).length;
export const total = comparisons.length;
export const questions = results.reduce((sum, dataset) => sum + dataset.n, 0).toLocaleString("en-US");

export const comparisonSummary =
  "The AgentMemory 0.9.37 candidate ranked first for evidence coverage in all six local comparisons on HotpotQA and LoCoMo. " +
  "We compared the first five results, 400 tokens and 1,200 tokens against archived runs of Mem0, Supermemory Local, LangGraph, Hindsight and SQLite FTS5. " +
  "That gives three cutoffs on each of two datasets. The eight benchmark suites cover AgentMemory’s own methods and include LoCoMo.";

export function retrievalMarkdown(origin: string) {
  return [
    "## Which memory tools retrieved the most evidence?",
    "",
    comparisonSummary,
    "",
    ...report.datasets.flatMap(({ name, n, rows }) => [
      "### " + name + " · " + n + " questions",
      "",
      "| System | First five | 400 tokens | 1,200 tokens |",
      "| --- | ---: | ---: | ---: |",
      ...rows.map(row => "| " + row.tool + " | " +
        limits.map(key => coveragePercent(row[key], n)).join(" | ") + " |"),
      "",
    ]),
    report.metric + " " + report.scope,
    "",
    "AgentMemory run " + report.date + " · Peer runs " + report.peerDate +
      " · [Counts and revisions](" + origin + reportPath + ") · [Local configurations](" + origin + "/comparison-runs.json)",
  ].join("\n");
}
