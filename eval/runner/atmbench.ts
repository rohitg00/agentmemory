import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { bm25Adapter } from "./adapters/bm25.js";
import { evidenceLocalAdapter, evidenceMode, evidenceReceipt } from "./adapters/evidence-local.js";
import { localHybridAdapter, localHybridProvenance } from "./adapters/local-hybrid.js";
import { WorkspaceAdapter, workspaceMode, workspaceReceipt } from "./adapters/workspace.js";
import { fingerprint } from "./fingerprint.js";
import { atmFixture, prepareAtmBench } from "./qa/atmbench/data.js";
import { atmScorer, retrieveAtmBench, scoreAtmRetrieval, TOP_K } from "./qa/atmbench/retrieval.js";
import { commandText } from "./qa/command.js";

async function main() {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({ args: argv, options: {
    adapter: { type: "string" },
    split: { type: "string" },
    offline: { type: "boolean" },
    "local-hybrid": { type: "boolean" },
    smoke: { type: "boolean", default: process.env.npm_lifecycle_event === "eval:atmbench:smoke" },
    out: { type: "string" },
  } });
  const split = values.split ?? "full";
  if (split !== "full" && split !== "hard") throw new Error("--split must be full or hard");
  if (values.smoke && values.split !== undefined) throw new Error("--smoke uses its own fixture; omit --split");
  if (values.smoke && values["local-hybrid"]) throw new Error("--smoke uses keyless BM25; omit --local-hybrid");
  if (values.adapter !== undefined && values["local-hybrid"]) throw new Error("Choose --adapter or --local-hybrid");
  const evidence = evidenceMode(values.adapter);
  const mode = evidence ? undefined : workspaceMode(values.adapter, "bm25");
  const adapter = evidence ?? (mode ? new WorkspaceAdapter(mode)
    : values["local-hybrid"] ? localHybridAdapter(!!values.offline) : bm25Adapter);
  const loaded = values.smoke
    ? { ...atmFixture(), dataset: null }
    : await prepareAtmBench(split, !!values.offline);
  const details = await retrieveAtmBench(loaded.sessions, loaded.questions, adapter);
  const metrics = scoreAtmRetrieval(details);
  const recall = metrics.overall.official.metrics["recall@10"];
  const hitRate = metrics.overall["any-evidence-hit@10"];
  const dense = mode?.includes("hybrid") || evidence === evidenceLocalAdapter;
  if (values.smoke && dense &&
      (details[0]?.retrieval_ids[0] !== "photo" || !details[1]?.retrieval_ids.includes("email1"))) {
    throw new Error("ATM-Bench hybrid fixture failed to recover known evidence");
  }
  if (values.smoke && !dense && (recall !== 0.5 || hitRate !== 2 / 3)) {
    throw new Error(`ATM-Bench smoke fixture failed: recall@10=${recall}, any-evidence-hit@10=${hitRate}`);
  }
  const out = resolve(values.out ?? "eval/reports/atmbench-" + new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  const write = (name: string, value: unknown) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + "\n");
  write("retrieval_recall_details.json", details);
  write("summary.json", {
    command: commandText(argv),
    fingerprint: fingerprint(!!mode),
    split: values.smoke ? "fixture" : split,
    scope: "retrieval-only",
    smoke: !!values.smoke,
    dataset: loaded.dataset,
    scorer: { repository: "https://github.com/JingbiaoMei/ATM-Bench", ...atmScorer },
    adapter: adapter.name, ...workspaceReceipt(adapter),
    ...(values["local-hybrid"] ? localHybridProvenance : {}),
    ...evidenceReceipt(adapter),
    corpusSize: loaded.sessions.length,
    questionCount: details.length,
    k: TOP_K,
    ...metrics,
  });
  console.log(`ATM-Bench ${values.smoke ? "smoke fixture" : split}: ${details.length} questions, ${loaded.sessions.length} memory items`);
  console.log(`Official recall@10: ${recall.toFixed(6)}; any-evidence hit@10: ${hitRate.toFixed(6)}`);
  console.log("ATM-Bench report: " + out);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
