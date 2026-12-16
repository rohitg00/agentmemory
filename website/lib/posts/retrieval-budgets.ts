import type { Post } from "../research";
import { limits, reportPath, results, retrieval, studyPath } from "../retrieval";
import { REPO_URL, SITE_URL } from "../site";

const counts = { label: "Counts and revisions (JSON)", href: SITE_URL + reportPath };
const methods = { label: "Retrieval protocol and local settings", href: REPO_URL + "/blob/main" + studyPath };

export const RETRIEVAL_BUDGETS: Post = {
  slug: "retrieval-budgets",
  title: "What do 800 extra tokens buy?",
  dek: "At 400 tokens, AgentMemory covered 30 more HotpotQA questions than the closest archived run. At 1,200 tokens, the gap fell to one.",
  date: "2026-12-16",
  order: 5,
  categories: ["benchmarks", "research"],
  author: "rohit-ghumare",
  tags: ["retrieval", "context budgets", "HotpotQA", "LoCoMo"],
  brief: {
    action: "Score the same ranked passages at the cutoff your agent actually uses. Count a hit only when every required source fits.",
    limit: "Two development datasets, three cutoffs each. This measured passage coverage against archived local runs. No model answered the questions.",
    reference: 1,
  },
  next: "multi-hop-evidence",
  body: [
    {
      kind: "p",
      text: "Take a login fix. The patch tells your agent what changed. A review from the previous week explains why the team shipped it. A cutoff between those two records gives the agent a perfectly accurate diff and no way to explain the decision.",
    },
    {
      kind: "p",
      text: "This is why we measure the evidence that survives a context limit. Our 0.9.37 candidate came first in six local comparisons. Those six results come from two sets of questions, each scored three ways. The most useful part of the result is how much the scores moved when we gave each system more room.[^1]",
    },
    { kind: "h2", text: "The gap closed on HotpotQA" },
    {
      kind: "p",
      text: "At 400 tokens, AgentMemory returned every required sentence for 175 of 200 questions. The closest archived system covered 145. Extending the cutoff to 1,200 tokens raised those counts to 193 and 192. We gained 18 complete questions. The other system gained 47.",
    },
    {
      kind: "p",
      text: "If you routinely pass 1,200 tokens of memory to a model, one question is a thin basis for choosing between systems. At 400 tokens, the 15 percentage point gap is a reason to test the same limit on your own workload.",
    },
    {
      kind: "table",
      compact: true,
      caption: "Questions with complete evidence. Each row compares the candidate with the highest count among the five archived local runs.",
      head: ["Dataset", "Cutoff", "AgentMemory", "Best archived", "Lead"],
      rows: results.flatMap(data => limits.map(key => [
        data.name, retrieval.limits[key], data[key].hits + " / " + data.n,
        data[key].runnerUp + " / " + data.n, "+" + data[key].lead,
      ])),
    },
    { kind: "h2", text: "Five results can be shorter than 400 tokens" },
    {
      kind: "p",
      text: "LoCoMo asks about conversations. One result can be a short reply. AgentMemory covered 859 questions in its first five results, but 978 in the first 400 tokens. A fixed result count and a fixed token limit answer different questions. A prompt with room for 400 tokens can fit many more than five short turns.",
    },
    {
      kind: "p",
      text: "Even at 1,200 tokens, we missed at least one required turn on 398 of the 1,531 questions. We can investigate those misses in two steps. Did search find the missing turn at all? If it did, how far down the list was it?",
    },
    { kind: "h2", text: "A test for your own agent" },
    {
      kind: "list",
      ordered: true,
      items: [
        "Pick real questions before changing the search settings. Mark every source the agent needs to answer each one.",
        "Record the ranked results once. Replay the same list at the limits you actually use, counting separators and any source labels you send.",
        "Count questions that kept all their sources. Inspect a few misses before spending more on context.",
        "Test the reader separately. In [another experiment](/research/multi-hop-evidence), both readers missed 93 questions despite having all the evidence.",
      ],
    },
    { kind: "h2", text: "How we scored these runs" },
    {
      kind: "p",
      text: "Our HotpotQA searches used the supplied articles for each question. LoCoMo covered ten conversations. We used both samples during development. We kept the original retrieval order and counted newline separators with the Qwen3 tokenizer. Every annotated sentence or turn had to appear in full after whitespace normalization. Identical passages could satisfy multiple annotations.[^2]",
    },
    {
      kind: "p",
      text: "We reran two AgentMemory builds and used archived local results from 12 December for the other systems. Some configurations disabled inference or reranking. We generated no answers in this comparison. The results apply to these settings and samples. They cannot tell us which hosted service would answer your questions best.[^3]",
    },
  ],
  reproduce: {
    intro: "Download the counts and run this command beside the file to print the margin in questions for each cutoff.",
    commands: `node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
const run = JSON.parse(readFileSync(".${reportPath}", "utf8"));
for (const { name, rows } of run.datasets) {
  const current = rows.find(row => row.tool === "AgentMemory");
  const peers = rows.filter(row => row.archived);
  for (const key of Object.keys(run.limits)) {
    const lead = current[key] - Math.max(...peers.map(row => row[key]));
    console.log(name, run.limits[key], lead);
  }
}
JS`,
    links: [counts, { label: "All scores", href: SITE_URL + "/benchmarks#retrieval" }],
  },
  references: [counts, methods, { label: "Archived configurations", href: SITE_URL + "/comparison-runs.json" }],
};
