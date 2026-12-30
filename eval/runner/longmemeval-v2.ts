import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { fingerprint, repositoryRoot } from "./fingerprint.js";
import { distribution } from "./qa/compact-report.js";
import { ensureDataset } from "./qa/datasets.js";
import { createTrajectorySearch, phraseCoverage, trajectoryBlocks, type Trajectory, type TrajectoryView, type V2Question } from "./qa/trajectory.js";

const { values } = parseArgs({ options: {
  tier: { type: "string", default: "small" }, view: { type: "string", default: "changes" },
  "context-tokens": { type: "string", default: "20000" }, "data-dir": { type: "string" },
  download: { type: "boolean", default: false }, out: { type: "string" },
} });
const { tier, view } = values;
if (tier !== "small" && tier !== "medium") throw new Error("Select --tier small or medium");
if (view !== "raw" && view !== "changes") throw new Error("Select --view raw or changes");
const limit = Number(values["context-tokens"]);
if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Expected a positive integer for --context-tokens");
if (!values.out || existsSync(values.out)) throw new Error("Choose a new directory with --out");

const root = values["data-dir"] ?? resolve(repositoryRoot, "eval/data/longmemeval/v2");
const dataset = "xiaowu0162/longmemeval-v2";
const pin = "f152293e235517d504809563c833d7190b8c713b";
async function verify(file: string, bytes: number, sha256: string) {
  const path = resolve(root, file);
  const result = await ensureDataset({
    name: "LongMemEval-V2 " + file, revision: dataset + "@" + pin, file, bytes, sha256, defaultPath: path,
    url: "https://huggingface.co/datasets/" + dataset + "/resolve/" + pin + "/" + file,
  }, path, { download: values.download, allowUnpinned: false });
  return { file, bytes: result.bytes, sha256: result.sha256, url: result.url };
}

const questionFile = await verify("questions.jsonl", 286186, "0a3ae5ebea938c24d7800e1e0b0828e08ae1646f939a53853b2b8cdc08e292b7");
const planFile = tier === "small"
  ? await verify("haystacks/lme_v2_small.json", 822632, "9b5301defb23a088a5f06e45ff8d5f35e569d78305a66d492046a9fff9b46593")
  : await verify("haystacks/lme_v2_medium.json", 4054244, "4756d5126347f0d18f045bb6c47b08cb3b23e9db24386cc48a9b2879e7969b59");
const historyFile = await verify("trajectories.jsonl", 1195604539, "363cec9a8e87aa8d9101ce4e600aadbf7031d674056ebe4f969e8424abc5f3c6");
const source = fingerprint(false);
const questions: V2Question[] = readFileSync(resolve(root, questionFile.file), "utf8").trim().split("\n").map(line => JSON.parse(line));
const plan: Record<string, string[]> = JSON.parse(readFileSync(resolve(root, planFile.file), "utf8"));
const required = new Map<string, string>();
for (const row of questions) {
  const history = plan[row.id];
  if (!history?.length) throw new Error("Missing history for " + row.id);
  for (const id of history) {
    if (required.has(id) && required.get(id) !== row.domain) throw new Error("History spans domains");
    required.set(id, row.domain);
  }
}

function timer() {
  const start = performance.now(), cpu = process.cpuUsage();
  return () => {
    const { user, system } = process.cpuUsage(cpu);
    return { wallMs: performance.now() - start, cpuMs: (user + system) / 1000 };
  };
}

const preparation = timer();
const corpus = new Map<string, string[]>();
const input = createReadStream(resolve(root, historyFile.file), { encoding: "utf8", highWaterMark: 1 << 20 });
for await (const line of createInterface({ input, crlfDelay: Infinity })) {
  const trace: Trajectory = JSON.parse(line);
  if (!required.has(trace.id)) continue;
  if (required.get(trace.id) !== trace.domain || corpus.has(trace.id)) throw new Error("Invalid trajectory " + trace.id);
  corpus.set(trace.id, trajectoryBlocks(trace, view));
}
if (corpus.size !== required.size) throw new Error("Incomplete trajectory set");
const preparationCost = preparation();

function evaluate(domain: string, view: TrajectoryView) {
  const build = timer();
  const sources = new Map<string, string[]>();
  for (const [id, owner] of required) {
    if (owner !== domain) continue;
    sources.set(id, corpus.get(id)!);
    corpus.delete(id);
  }
  const search = createTrajectorySearch(sources, view);
  const index = { ...build(), trajectories: sources.size };
  const rows = questions.filter(row => row.domain === domain).map(row => {
    const history = plan[row.id];
    const { packed, ...metrics } = search(row.question, history, limit);
    return { id: row.id, domain, hasImage: Boolean(row.image), historySize: history.length,
      excerpts: packed.length, ...metrics, coverage: phraseCoverage(row, packed) };
  });
  return { index, rows };
}

function summarize(rows: ReturnType<typeof evaluate>["rows"]) {
  const scored = rows.flatMap(row => row.coverage ? [row.coverage] : []);
  return {
    prepared: rows.length, withImages: rows.filter(row => row.hasImage).length,
    empty: rows.filter(row => row.excerpts === 0).length,
    phraseCoverage: {
      eligible: scored.length, complete: scored.filter(row => row.complete).length, any: scored.filter(row => row.hits).length,
      matched: scored.reduce((sum, row) => sum + row.hits, 0), phrases: scored.reduce((sum, row) => sum + row.phrases, 0),
    },
    tokens: distribution(rows.map(row => row.tokens)),
    searchMs: distribution(rows.map(row => row.searchMs)), searchCpuMs: distribution(rows.map(row => row.searchCpuMs)),
    totalMs: distribution(rows.map(row => row.totalMs)), totalCpuMs: distribution(rows.map(row => row.totalCpuMs)),
  };
}

const domains = [...new Set(questions.map(q => q.domain))].sort()
  .map(domain => ({ domain, ...evaluate(domain, view) }));
const rows = domains.flatMap(d => d.rows);
const totals = summarize(rows);
if (rows.length !== 451 || new Set(rows.map(row => row.id)).size !== 451 || totals.phraseCoverage.eligible !== 225) {
  throw new Error("Incomplete LongMemEval-V2 run");
}
const report = {
  benchmark: "LongMemEval-V2", tier, view, source, dataset: [questionFile, planFile, historyFile],
  scope: "Text retrieval only. Phrase coverage ignores order and excludes image questions. Total time includes search and packing.",
  accuracy: null, comparable: false, tokenizer: "o200k_base", contextTokens: limit, preparation: preparationCost,
  ...totals, byDomain: Object.fromEntries(domains.map(d => [d.domain, { index: d.index, ...summarize(d.rows) }])),
  processPeakRssMiB: process.resourceUsage().maxRSS / 1024,
};
const out = resolve(values.out);
mkdirSync(dirname(out), { recursive: true });
mkdirSync(out, { mode: 0o700 });
writeFileSync(resolve(out, "receipts.ndjson"), rows.map(row => JSON.stringify(row)).join("\n") + "\n", { flag: "wx" });
writeFileSync(resolve(out, "summary.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ tier, view, ...totals, processPeakRssMiB: report.processPeakRssMiB, out }));
