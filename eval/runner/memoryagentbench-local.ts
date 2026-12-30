import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { evidenceModel, prepareEvidenceModel } from "./adapters/evidence-model.js";
import { fileDigest, fingerprint } from "./fingerprint.js";
import { primaryMetric, summarizeLocalGrades } from "./qa/memoryagentbench/benchmark.js";
import { classify } from "./qa/memoryagentbench/classify.js";
import { evaluatorWorker, loadMab, runtimePython, UPSTREAM } from "./qa/memoryagentbench/data.js";
import { eventReader, type EventQuestion } from "./qa/memoryagentbench/events.js";
import { pythonRows } from "./qa/python-json.js";

const tasks = {
  classification: { split: "Test_Time_Learning", prefix: "icl_", count: 500, sources: 5 },
  events: { split: "Accurate_Retrieval", prefix: "eventqa_", count: 1500, sources: 3 },
  recommendations: { split: "Test_Time_Learning", prefix: "recsys_", count: 200, sources: 1 },
  facts: { split: "Conflict_Resolution", prefix: "factconsolidation_", count: 800, sources: 8 },
} as const;
const { values } = parseArgs({ options: {
  offline: { type: "boolean" }, out: { type: "string" }, task: { type: "string" },
} });
const name = values.task;
if (name !== "classification" && name !== "events" && name !== "facts" && name !== "recommendations") {
  throw new Error("--task must be classification, events, facts or recommendations");
}
const scope = tasks[name];
const out = resolve(values.out ?? "eval/reports/mab-" + name + "-" + new Date().toISOString().replace(/[:.]/g, "-"));
const run = fingerprint(false);
mkdirSync(out, { recursive: true });
if (name === "classification") await prepareEvidenceModel(!values.offline);
const { python, metadata } = runtimePython();
const { items, dataset, env } = await loadMab(python, { fixture: false, offline: !!values.offline, split: scope.split });
const selected = items.filter(q => q.type.startsWith(scope.prefix));
const groups = new Map<string, typeof selected>();
for (const item of selected) {
  const group = groups.get(item.groupKey);
  if (group) group.push(item);
  else groups.set(item.groupKey, [item]);
}
if (!dataset.pinned || new Set(selected.map(q => q.type)).size !== scope.sources ||
    selected.length !== scope.count || new Set(selected.map(q => q.id)).size !== selected.length) {
  throw new Error("Incomplete pinned MemoryAgentBench task " + name);
}

async function predict(chunks: string[], questions: string[]) {
  if (name === "classification") return classify(python, chunks, questions);
  if (name === "recommendations") {
    const script = fileURLToPath(new URL("./qa/memoryagentbench/recommend.py", import.meta.url));
    const catalog = await scorer.ask<string[]>({ action: "movie-catalog" });
    const predictions = await pythonRows([script], { chunks, questions, catalog }, questions.length, python);
    if (!predictions.every((x): x is string => typeof x === "string" && x.split("\n").length === 20)) {
      throw new Error("Expected 20 ReDial recommendations per question");
    }
    return { predictions };
  }
  const script = fileURLToPath(new URL("./qa/memoryagentbench/structured.py", import.meta.url));
  if (name === "facts") {
    const predictions = await pythonRows([script], { task: name, chunks, questions }, questions.length, python);
    if (!predictions.every((x): x is string => typeof x === "string" && !!x.trim())) throw new Error("Invalid fact");
    return { predictions };
  }
  const events = await pythonRows([script], { task: name, questions }, questions.length, python);
  const read = eventReader(chunks);
  return { predictions: (events as EventQuestion[]).map(read) };
}

const scorer = evaluatorWorker(python, env);
const metric = primaryMetric(selected[0].type);
const results = [];
const receipts = [];
try {
  for (const group of groups.values()) {
    const { type: source, groupKey, haystack } = group[0];
    const { predictions, ...fit } = await predict(haystack.map(doc => doc.content), group.map(q => q.question));
    const scores: number[] = [];
    for (const [i, { id, task }] of group.entries()) {
      if (!task || primaryMetric(task.source) !== metric) throw new Error("Missing or mismatched task metadata");
      const output = predictions[i];
      const grades = await scorer.ask<Record<string, number>>({ action: "metrics", task, output });
      const score = grades[metric];
      receipts.push({ id, output, score });
      scores.push(score);
    }
    const stats = summarizeLocalGrades(metric, scores);
    console.log(groupKey, group.length, stats);
    results.push({ source, groupKey, questions: group.length, ...stats, fit });
  }
} finally {
  await scorer.close();
}
const receiptPath = join(out, "receipts.ndjson");
writeFileSync(receiptPath, receipts.map(row => JSON.stringify(row) + "\n").join(""), { flag: "wx" });
const totals = summarizeLocalGrades(metric, receipts.map(row => row.score));
writeFileSync(join(out, "summary.json"), JSON.stringify({
  scope: "MemoryAgentBench " + name + " only", full: false, metric, questions: receipts.length,
  ...totals, results, dataset, upstream: UPSTREAM,
  ...(name === "classification" && { encoder: evidenceModel }),
  evaluator: metadata, receiptsSha256: fileDigest(receiptPath), run,
}, null, 2) + "\n", { flag: "wx" });
console.log(name, receipts.length, totals);
